from django.test import TestCase
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APIClient
from django.contrib.auth import get_user_model
from django.core import mail
from datetime import timedelta
from django.utils import timezone
from trywise.models import (
    Product,
    Order,
    OrderItem,
    OrderItemStatus,
    OrderStatus,
    EmailOTP,
    ExchangeApprovalStatus,
    OTPPurpose,
    UserRole,
)
from trywise.views import read_registration_token, expire_overdue_orders

User = get_user_model()


class AuthAndOTPAPITests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.register_url = reverse('register')
        self.verify_reg_otp_url = reverse('verify-registration-otp')
        self.login_url = reverse('login')
        self.verify_login_otp_url = reverse('verify-login-otp')
        self.forgot_pwd_url = reverse('forgot-password')
        self.reset_pwd_url = reverse('reset-password')

    def test_customer_register_requires_otp_and_activates(self):
        # 1. Initiate registration
        reg_payload = {
            'full_name': 'Alice Smith',
            'email': 'alice@example.com',
            'password': 'Password123!',
            'confirm_password': 'Password123!',
            'role': 'customer'
        }
        res = self.client.post(self.register_url, reg_payload, format='json')
        self.assertEqual(res.status_code, status.HTTP_201_CREATED)
        self.assertTrue(res.data.get('verification_required'))
        temp_token = res.data['temp_token']

        # User is NOT created in DB prior to verification (Second approach)
        self.assertFalse(User.objects.filter(email='alice@example.com').exists())

        # Retrieve OTP from signed registration payload or in-memory store
        reg_data = read_registration_token(temp_token)
        self.assertIsNotNone(reg_data)
        otp_code = reg_data['otp']
        self.assertEqual(len(otp_code), 6)
        self.assertTrue(len(mail.outbox) > 0)

        # 2. Verify with wrong OTP
        wrong_res = self.client.post(self.verify_reg_otp_url, {
            'temp_token': temp_token,
            'otp': '000000'
        }, format='json')
        self.assertEqual(wrong_res.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertFalse(User.objects.filter(email='alice@example.com').exists())

        # 3. Verify with correct OTP
        valid_res = self.client.post(self.verify_reg_otp_url, {
            'temp_token': temp_token,
            'otp': otp_code
        }, format='json')
        self.assertEqual(valid_res.status_code, status.HTTP_200_OK)
        self.assertIn('tokens', valid_res.data)

        # Now the active user is created in database
        user = User.objects.get(email='alice@example.com')
        self.assertTrue(user.is_active)

    def test_store_owner_login_requires_2fa_otp(self):
        # Create active store owner
        owner = User.objects.create_user(
            username='storeowner1',
            email='owner@trywise.com',
            password='Password123!',
            role=UserRole.STORE_OWNER,
            is_active=True
        )

        # 1. Login attempt
        res = self.client.post(self.login_url, {
            'email_or_username': 'owner@trywise.com',
            'password': 'Password123!'
        }, format='json')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertTrue(res.data.get('otp_required'))
        temp_token = res.data['temp_token']

        # 2. Check OTP generated
        otp_record = EmailOTP.objects.get(user=owner, purpose=OTPPurpose.STORE_LOGIN, is_used=False)

        # 3. Verify OTP
        otp_res = self.client.post(self.verify_login_otp_url, {
            'temp_token': temp_token,
            'otp': otp_record.code
        }, format='json')
        self.assertEqual(otp_res.status_code, status.HTTP_200_OK)
        self.assertIn('tokens', otp_res.data)
        self.assertEqual(otp_res.data['user']['email'], 'owner@trywise.com')

    def test_customer_login_no_otp_required(self):
        User.objects.create_user(
            username='cust1',
            email='cust@trywise.com',
            password='Password123!',
            role=UserRole.CUSTOMER,
            is_active=True
        )

        res = self.client.post(self.login_url, {
            'email_or_username': 'cust@trywise.com',
            'password': 'Password123!'
        }, format='json')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertFalse(res.data.get('otp_required', False))
        self.assertIn('tokens', res.data)

    def test_forgot_and_reset_password_flow(self):
        user = User.objects.create_user(
            username='resetuser',
            email='reset@example.com',
            password='OldPassword123!',
            role=UserRole.CUSTOMER,
            is_active=True
        )

        # 1. Request reset
        req_res = self.client.post(self.forgot_pwd_url, {'email': 'reset@example.com'}, format='json')
        self.assertEqual(req_res.status_code, status.HTTP_200_OK)

        otp_record = EmailOTP.objects.get(user=user, purpose=OTPPurpose.PASSWORD_RESET, is_used=False)

        # 2. Submit new password with OTP
        reset_res = self.client.post(self.reset_pwd_url, {
            'email': 'reset@example.com',
            'otp': otp_record.code,
            'new_password': 'NewPassword123!',
            'confirm_password': 'NewPassword123!'
        }, format='json')
        self.assertEqual(reset_res.status_code, status.HTTP_200_OK)

        # 3. Verify login with new password
        login_res = self.client.post(self.login_url, {
            'email_or_username': 'reset@example.com',
            'password': 'NewPassword123!'
        }, format='json')
        self.assertEqual(login_res.status_code, status.HTTP_200_OK)


class ProductOrderAndRevenueAPITests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.products_url = reverse('product-list-create')
        self.orders_url = reverse('order-list-create')
        self.revenue_url = reverse('store-revenue')

        self.store_owner = User.objects.create_user(
            username='owner_biz',
            email='owner@store.com',
            password='Password123!',
            role=UserRole.STORE_OWNER,
            is_active=True
        )

        self.customer = User.objects.create_user(
            username='customer_jane',
            email='jane@customer.com',
            password='Password123!',
            role=UserRole.CUSTOMER,
            is_active=True
        )

    def test_product_update_propagates_price_to_active_orders(self):
        # 1. Create product at price 2000
        self.client.force_authenticate(user=self.store_owner)
        prod_res = self.client.post(self.products_url, {
            'name': 'Cashmere Sweater',
            'category': 'Women',
            'price': 2000.00,
            'size_s': 10,
            'size_m': 10,
            'size_l': 10,
            'size_xl': 10,
        }, format='json')
        prod_id = prod_res.data['id']

        # 2. Customer places order for 2 of Size M (Total = 4000)
        self.client.force_authenticate(user=self.customer)
        ord_res = self.client.post(self.orders_url, {
            'items': [{'product_id': prod_id, 'size': 'M', 'quantity': 2}]
        }, format='json')
        order_id = ord_res.data['order']['id']
        self.assertEqual(float(ord_res.data['order']['total_price']), 4000.00)

        # 3. Store owner runs a flash sale, updating price to 1500 with original_price 2000
        self.client.force_authenticate(user=self.store_owner)
        patch_res = self.client.patch(reverse('product-detail', kwargs={'pk': prod_id}), {
            'name': 'Cashmere Sweater Sale Edition',
            'price': 1500.00,
            'original_price': 2000.00,
        }, format='json')
        self.assertEqual(patch_res.status_code, status.HTTP_200_OK)
        self.assertTrue(patch_res.data['is_on_sale'])
        self.assertEqual(patch_res.data['discount_percent'], 25)

        # 4. Check that the active pending order automatically updated to 3000!
        order = Order.objects.get(id=order_id)
        self.assertEqual(float(order.total_price), 3000.00)
        item = order.items.first()
        self.assertEqual(float(item.price), 1500.00)

    def test_partial_purchase_and_restocking(self):
        # Product 1: Initial stock 5
        self.client.force_authenticate(user=self.store_owner)
        p1 = Product.objects.create(name='P1', category='Men', price=1000, size_m=5, created_by=self.store_owner)
        # Product 2: Initial stock 5
        p2 = Product.objects.create(name='P2', category='Men', price=2000, size_l=5, created_by=self.store_owner)

        # Customer bags both (Stock becomes 4 and 4)
        self.client.force_authenticate(user=self.customer)
        ord_res = self.client.post(self.orders_url, {
            'items': [
                {'product_id': p1.id, 'size': 'M', 'quantity': 1},
                {'product_id': p2.id, 'size': 'L', 'quantity': 1},
            ]
        }, format='json')
        order_id = ord_res.data['order']['id']
        p1.refresh_from_db()
        p2.refresh_from_db()
        self.assertEqual(p1.size_m, 4)
        self.assertEqual(p2.size_l, 4)

        order = Order.objects.get(id=order_id)
        item1 = order.items.get(product=p1)
        item2 = order.items.get(product=p2)

        # Store owner completes trial: customer purchases item 1 (P1), returns/restocks item 2 (P2)
        self.client.force_authenticate(user=self.store_owner)
        comp_res = self.client.patch(reverse('order-detail', kwargs={'pk': order_id}), {
            'status': OrderStatus.COMPLETED,
            'item_actions': [
                {'item_id': item1.id, 'action': 'purchased'},
                {'item_id': item2.id, 'action': 'restocked'},
            ]
        }, format='json')
        self.assertEqual(comp_res.status_code, status.HTTP_200_OK)

        # Verify restocked inventory: P1 stays 4, P2 goes back to 5!
        p1.refresh_from_db()
        p2.refresh_from_db()
        self.assertEqual(p1.size_m, 4)
        self.assertEqual(p2.size_l, 5)

        # Verify final price is 1000 (only purchased item 1)
        order.refresh_from_db()
        self.assertEqual(float(order.final_price), 1000.00)

    def test_order_cancelled_restocks_all_items(self):
        self.client.force_authenticate(user=self.store_owner)
        p = Product.objects.create(name='T-Shirt', category='Men', price=500, size_s=10, created_by=self.store_owner)

        # Order 3 items (stock becomes 7)
        self.client.force_authenticate(user=self.customer)
        ord_res = self.client.post(self.orders_url, {
            'items': [{'product_id': p.id, 'size': 'S', 'quantity': 3}]
        }, format='json')
        order_id = ord_res.data['order']['id']
        p.refresh_from_db()
        self.assertEqual(p.size_s, 7)

        # Store owner cancels order
        self.client.force_authenticate(user=self.store_owner)
        cancel_res = self.client.patch(reverse('order-detail', kwargs={'pk': order_id}), {
            'status': OrderStatus.CANCELLED
        }, format='json')
        self.assertEqual(cancel_res.status_code, status.HTTP_200_OK)

        # Stock is fully restored to 10!
        p.refresh_from_db()
        self.assertEqual(p.size_s, 10)

    def test_store_revenue_endpoint(self):
        # Create a completed order
        order = Order.objects.create(
            customer=self.customer,
            total_price=3000.00,
            final_price=2500.00,
            status=OrderStatus.COMPLETED
        )
        OrderItem.objects.create(
            order=order,
            product=None,
            product_name='Blazer',
            size='M',
            quantity=1,
            price=2500.00,
            status=OrderItemStatus.PURCHASED
        )

        self.client.force_authenticate(user=self.store_owner)
        res = self.client.get(self.revenue_url, {'period': 'all'})
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertEqual(res.data['total_revenue'], 2500.00)
        self.assertEqual(res.data['completed_orders_count'], 1)
        self.assertEqual(res.data['items_sold_count'], 1)

    def test_single_store_owner_registration_prevented(self):
        # A store owner already exists in setUp (self.store_owner)
        payload = {
            'full_name': 'Second Owner',
            'email': 'second_owner@example.com',
            'password': 'Password123!',
            'confirm_password': 'Password123!',
            'role': 'store_owner'
        }
        res = self.client.post(reverse('register'), payload, format='json')
        self.assertEqual(res.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn('role', res.data)
        self.assertIn('single authorized store owner', str(res.data['role']))

    def test_status_change_to_ready_sets_deadline_and_emails_customer(self):
        self.client.force_authenticate(user=self.customer)
        p = Product.objects.create(name='Polo', category='Men', price=999, size_m=5, created_by=self.store_owner)
        ord_res = self.client.post(self.orders_url, {
            'items': [{'product_id': p.id, 'size': 'M', 'quantity': 1}]
        }, format='json')
        order_id = ord_res.data['order']['id']

        # Store owner marks order as Ready for Pickup
        mail.outbox = []
        self.client.force_authenticate(user=self.store_owner)
        res = self.client.patch(reverse('order-detail', kwargs={'pk': order_id}), {
            'status': OrderStatus.READY
        }, format='json')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertIsNotNone(res.data['ready_at'])
        self.assertIsNotNone(res.data['expires_at'])

        # Customer received the trial ready notification email
        self.assertTrue(len(mail.outbox) > 0)
        customer_email = mail.outbox[-1]
        self.assertIn(self.customer.email, customer_email.to)
        self.assertIn('Ready to Try On', customer_email.subject)

    def test_overdue_trial_order_auto_expired_and_restocked(self):
        from django.utils import timezone
        from datetime import timedelta
        from trywise.views import expire_overdue_orders

        # Create order already in Ready status but expired 1 hour ago
        p = Product.objects.create(name='Jacket', category='Men', price=3999, size_l=2, created_by=self.store_owner)
        order = Order.objects.create(
            customer=self.customer,
            total_price=3999.00,
            status=OrderStatus.READY,
            ready_at=timezone.now() - timedelta(hours=25),
            expires_at=timezone.now() - timedelta(hours=1)
        )
        OrderItem.objects.create(
            order=order,
            product=p,
            product_name=p.name,
            size='L',
            quantity=1,
            price=3999.00,
            status=OrderItemStatus.RESERVED,
            is_restocked=False
        )

        mail.outbox = []
        # Run auto expiration
        expire_overdue_orders()

        order.refresh_from_db()
        p.refresh_from_db()

        # Order is cancelled, price is 0, item is restocked back to product!
        self.assertEqual(order.status, OrderStatus.CANCELLED)
        self.assertEqual(order.final_price, 0.00)
        self.assertEqual(p.size_l, 3)

        # Customer received cancellation notification email
        self.assertTrue(len(mail.outbox) > 0)
        cancellation_email = mail.outbox[-1]
        self.assertIn('Expired', cancellation_email.subject)

    def test_store_revenue_view_periods_including_this_month_and_custom(self):
        from django.utils import timezone
        revenue_url = reverse('store-revenue')

        # Create a completed order with 1 sold and 1 restocked item
        p1 = Product.objects.create(name='Shirt', category='Men', price=1000, size_m=5, created_by=self.store_owner)
        order = Order.objects.create(
            customer=self.customer,
            total_price=2000.00,
            final_price=1000.00,
            status=OrderStatus.COMPLETED
        )
        OrderItem.objects.create(
            order=order, product=p1, size='M', quantity=1, price=1000, status=OrderItemStatus.PURCHASED, is_restocked=False
        )
        OrderItem.objects.create(
            order=order, product=p1, size='M', quantity=1, price=1000, status=OrderItemStatus.RESTOCKED, is_restocked=True
        )

        self.client.force_authenticate(user=self.store_owner)

        # Test 'this_month'
        res_month = self.client.get(revenue_url, {'period': 'this_month'})
        self.assertEqual(res_month.status_code, status.HTTP_200_OK)
        self.assertEqual(res_month.data['completed_orders_count'], 1)
        self.assertEqual(res_month.data['items_sold_count'], 1)
        self.assertEqual(res_month.data['items_restocked_count'], 1)

        # Test 'custom'
        now = timezone.now()
        res_custom = self.client.get(revenue_url, {'period': 'custom', 'year': now.year, 'month': now.month})
        self.assertEqual(res_custom.status_code, status.HTTP_200_OK)
        self.assertEqual(res_custom.data['completed_orders_count'], 1)
        self.assertEqual(res_custom.data['items_sold_count'], 1)
        self.assertEqual(res_custom.data['items_restocked_count'], 1)

    def test_store_configuration_api_and_dynamic_trial_hold(self):
        config_url = reverse('store-config')
        self.client.force_authenticate(user=self.store_owner)

        # 1. Get default store config
        res = self.client.get(config_url)
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertIn('trial_duration_value', res.data)
        self.assertIn('trial_duration_unit', res.data)

        # 2. Update config to 45 minutes
        put_res = self.client.put(config_url, {
            'trial_duration_value': 45,
            'trial_duration_unit': 'minutes'
        }, format='json')
        self.assertEqual(put_res.status_code, status.HTTP_200_OK)
        self.assertEqual(put_res.data['trial_duration_value'], 45)
        self.assertEqual(put_res.data['trial_duration_unit'], 'minutes')

        # 3. Mark an order Ready for Pickup - should use store config (45 minutes)
        p = Product.objects.create(name='Pants', category='Men', price=1500, size_m=2, created_by=self.store_owner)
        order1 = Order.objects.create(customer=self.customer, total_price=1500.00, status=OrderStatus.ACCEPTED)
        OrderItem.objects.create(order=order1, product=p, size='M', quantity=1, price=1500)

        order_url = reverse('order-detail', kwargs={'pk': order1.id})
        update_res = self.client.put(order_url, {'status': 'Ready for Pickup'}, format='json')
        self.assertEqual(update_res.status_code, status.HTTP_200_OK)
        order1.refresh_from_db()
        diff1 = (order1.expires_at - order1.ready_at).total_seconds() / 60
        self.assertAlmostEqual(diff1, 45, delta=1)

        # 4. Mark another order Ready for Pickup with PER-ORDER override (e.g. 2 hours)
        order2 = Order.objects.create(customer=self.customer, total_price=1500.00, status=OrderStatus.ACCEPTED)
        OrderItem.objects.create(order=order2, product=p, size='M', quantity=1, price=1500)
        order2_url = reverse('order-detail', kwargs={'pk': order2.id})
        override_res = self.client.put(order2_url, {
            'status': 'Ready for Pickup',
            'hold_duration_value': 2,
            'hold_duration_unit': 'hours'
        }, format='json')
        self.assertEqual(override_res.status_code, status.HTTP_200_OK)
        order2.refresh_from_db()
        diff2 = (order2.expires_at - order2.ready_at).total_seconds() / 3600
        self.assertAlmostEqual(diff2, 2, delta=0.1)

    def test_reservation_deadline_updated_sends_email_to_customer(self):
        from datetime import timedelta
        from django.utils import timezone

        self.client.force_authenticate(user=self.store_owner)
        mail.outbox.clear()

        # Create a product and an order already in 'Ready for Pickup'
        p = Product.objects.create(name='Silk Shirt', category='Women', price=2000, size_s=3, created_by=self.store_owner)
        order = Order.objects.create(
            customer=self.customer,
            total_price=2000.00,
            status=OrderStatus.READY,
            ready_at=timezone.now() - timedelta(minutes=10),
            expires_at=timezone.now() + timedelta(minutes=20)
        )
        OrderItem.objects.create(order=order, product=p, size='S', quantity=1, price=2000)

        order_url = reverse('order-detail', kwargs={'pk': order.id})

        # 1. Store Owner extends the reservation timeframe to 60 minutes
        extend_res = self.client.put(order_url, {
            'status': 'Ready for Pickup',
            'hold_duration_value': 60,
            'hold_duration_unit': 'minutes'
        }, format='json')

        self.assertEqual(extend_res.status_code, status.HTTP_200_OK)
        order.refresh_from_db()
        self.assertTrue(order.is_deadline_updated)

        # Verify email was sent to customer
        self.assertGreaterEqual(len(mail.outbox), 1)
        update_email = mail.outbox[-1]
        self.assertIn(self.customer.email, update_email.to)
        self.assertIn("Trial Reservation Extended!", update_email.subject)
        self.assertIn("1 hour", update_email.body)

        # 2. Store Owner decreases the reservation timeframe to 15 minutes
        mail.outbox.clear()
        shorten_res = self.client.put(order_url, {
            'status': 'Ready for Pickup',
            'hold_duration_value': 15,
            'hold_duration_unit': 'minutes'
        }, format='json')

        self.assertEqual(shorten_res.status_code, status.HTTP_200_OK)
        order.refresh_from_db()
        self.assertTrue(order.is_deadline_updated)

        # Verify email was sent to customer for update/decrease
        self.assertGreaterEqual(len(mail.outbox), 1)
        shorten_email = mail.outbox[-1]
        self.assertIn(self.customer.email, shorten_email.to)
        self.assertIn("Trial Reservation Updated", shorten_email.subject)
        self.assertIn("15 minutes", shorten_email.body)

    def test_trial_reservation_anchored_to_original_ready_at_and_notify_ready(self):
        from datetime import timedelta
        from django.utils import timezone

        self.client.force_authenticate(user=self.store_owner)
        mail.outbox.clear()

        # Step 1: Initial reservation at 11:00 for 5 minutes
        fixed_ready_at = timezone.now() - timedelta(minutes=1) # 1 minute ago (11:00)
        p = Product.objects.create(name='Polo', category='Men', price=1000, size_m=5, created_by=self.store_owner)
        order = Order.objects.create(
            customer=self.customer,
            total_price=1000.00,
            status=OrderStatus.READY,
            ready_at=fixed_ready_at,
            expires_at=fixed_ready_at + timedelta(minutes=5)
        )
        OrderItem.objects.create(order=order, product=p, size='M', quantity=1, price=1000)

        order_url = reverse('order-detail', kwargs={'pk': order.id})

        # Step 2: At 11:01, store owner updates duration to 6 minutes
        res_6min = self.client.put(order_url, {
            'status': 'Ready for Pickup',
            'hold_duration_value': 6,
            'hold_duration_unit': 'minutes'
        }, format='json')
        self.assertEqual(res_6min.status_code, status.HTTP_200_OK)

        order.refresh_from_db()
        # Original ready_at must NOT change:
        self.assertEqual(order.ready_at, fixed_ready_at)
        # Expiration must be calculated from fixed_ready_at (11:00 + 6m = 11:06):
        self.assertEqual(order.expires_at, fixed_ready_at + timedelta(minutes=6))

        # Step 3: Store owner updates duration to 4 minutes
        res_4min = self.client.put(order_url, {
            'status': 'Ready for Pickup',
            'hold_duration_value': 4,
            'hold_duration_unit': 'minutes'
        }, format='json')
        self.assertEqual(res_4min.status_code, status.HTTP_200_OK)

        order.refresh_from_db()
        self.assertEqual(order.ready_at, fixed_ready_at)
        self.assertEqual(order.expires_at, fixed_ready_at + timedelta(minutes=4))

        # Step 4: Resend ready email with notify_ready: True
        mail.outbox.clear()
        res_ready = self.client.put(order_url, {
            'status': 'Ready for Pickup',
            'notify_ready': True
        }, format='json')
        self.assertEqual(res_ready.status_code, status.HTTP_200_OK)
        self.assertGreaterEqual(len(mail.outbox), 1)
        self.assertIn("Ready to Try On", mail.outbox[-1].subject)


class CustomerCartAPITests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.cart_url = reverse('customer-cart')
        self.orders_url = reverse('order-list-create')

        self.owner = User.objects.create_user(
            username='owner_cart_test',
            email='owner_cart_test@example.com',
            password='Password123!',
            role=UserRole.STORE_OWNER,
            is_active=True
        )
        self.customer = User.objects.create_user(
            username='cartuser',
            email='cartuser@example.com',
            password='Password123!',
            role=UserRole.CUSTOMER,
            is_active=True
        )
        self.product = Product.objects.create(
            created_by=self.owner,
            name='Summer Linen Shirt',
            price=1499.00,
            category='Men',
            size_s=5,
            size_m=10,
            size_l=8,
            size_xl=2
        )

    def test_customer_cart_cross_device_persistence(self):
        self.client.force_authenticate(user=self.customer)

        # 1. Device A: Add item to cart
        add_res = self.client.post(self.cart_url, {
            'productId': self.product.id,
            'size': 'M',
            'quantity': 2
        }, format='json')
        self.assertEqual(add_res.status_code, status.HTTP_200_OK)
        self.assertEqual(len(add_res.data), 1)
        self.assertEqual(add_res.data[0]['size'], 'M')
        self.assertEqual(add_res.data[0]['quantity'], 2)

        # 2. Device B (simulated by fresh client authenticated as same customer): Fetch cart
        device_b_client = APIClient()
        device_b_client.force_authenticate(user=self.customer)
        get_res = device_b_client.get(self.cart_url)
        self.assertEqual(get_res.status_code, status.HTTP_200_OK)
        self.assertEqual(len(get_res.data), 1)
        self.assertEqual(get_res.data[0]['name'], 'Summer Linen Shirt')
        self.assertEqual(get_res.data[0]['productId'], self.product.id)

        # 3. Increase quantity
        inc_res = device_b_client.post(self.cart_url, {
            'productId': self.product.id,
            'size': 'M',
            'quantity': 1
        }, format='json')
        self.assertEqual(inc_res.status_code, status.HTTP_200_OK)
        self.assertEqual(inc_res.data[0]['quantity'], 3)

        # 4. Remove single item
        del_res = device_b_client.delete(f"{self.cart_url}?productId={self.product.id}&size=M")
        self.assertEqual(del_res.status_code, status.HTTP_200_OK)
        self.assertEqual(len(del_res.data), 0)

        # 5. Order submission clears cloud cart
        device_b_client.post(self.cart_url, {
            'productId': self.product.id,
            'size': 'S',
            'quantity': 1
        }, format='json')

        order_res = device_b_client.post(self.orders_url, {
            'items': [{'product_id': self.product.id, 'size': 'S', 'quantity': 1}]
        }, format='json')
        self.assertEqual(order_res.status_code, status.HTTP_201_CREATED)

        # Ensure cloud cart is now empty
        final_cart_res = device_b_client.get(self.cart_url)
        self.assertEqual(len(final_cart_res.data), 0)


class PartialQuantityCheckoutTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.orders_url = reverse('order-list-create')
        self.revenue_url = reverse('store-revenue')

        self.owner = User.objects.create_user(
            username='owner_partial',
            email='owner_partial@example.com',
            password='Password123!',
            role=UserRole.STORE_OWNER,
            is_active=True
        )
        self.customer_a = User.objects.create_user(
            username='cust_a',
            email='cust_a@example.com',
            password='Password123!',
            role=UserRole.CUSTOMER,
            is_active=True
        )
        self.customer_b = User.objects.create_user(
            username='cust_b',
            email='cust_b@example.com',
            password='Password123!',
            role=UserRole.CUSTOMER,
            is_active=True
        )
        self.product = Product.objects.create(
            created_by=self.owner,
            name='Classic Formal Shirt',
            price=1000.00,
            category='Men',
            size_m=5
        )

    def test_partial_quantity_purchase_restocks_remainder_for_next_customer(self):
        # 1. Customer A reserves all 5 units -> stock becomes 0
        self.client.force_authenticate(user=self.customer_a)
        res_a = self.client.post(self.orders_url, {
            'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 5}]
        }, format='json')
        self.assertEqual(res_a.status_code, status.HTTP_201_CREATED)
        order_a_id = res_a.data['order']['id']
        item_a_id = res_a.data['order']['items'][0]['id']

        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 0)

        # 2. Customer B tries to order 2 while Customer A's trial is still open -> blocked (no double-booking)
        self.client.force_authenticate(user=self.customer_b)
        res_b_blocked = self.client.post(self.orders_url, {
            'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 2}]
        }, format='json')
        self.assertEqual(res_b_blocked.status_code, status.HTTP_400_BAD_REQUEST)

        # 3. Store owner completes Customer A's trial with 3 bought (2 restocked atomically)
        self.client.force_authenticate(user=self.owner)
        comp_res = self.client.patch(reverse('order-detail', kwargs={'pk': order_a_id}), {
            'status': OrderStatus.COMPLETED,
            'item_actions': [
                {'item_id': item_a_id, 'action': 'partial', 'purchased_quantity': 3}
            ]
        }, format='json')
        self.assertEqual(comp_res.status_code, status.HTTP_200_OK)
        self.assertEqual(float(comp_res.data['final_price']), 3000.00)
        self.assertEqual(comp_res.data['items'][0]['purchased_quantity'], 3)
        self.assertEqual(comp_res.data['items'][0]['restocked_quantity'], 2)
        self.assertEqual(comp_res.data['items'][0]['status'], OrderItemStatus.PARTIALLY_PURCHASED)

        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 2)

        # 4. Customer B can now successfully order the 2 restocked units
        self.client.force_authenticate(user=self.customer_b)
        res_b_ok = self.client.post(self.orders_url, {
            'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 2}]
        }, format='json')
        self.assertEqual(res_b_ok.status_code, status.HTTP_201_CREATED)

        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 0)

        # 5. Store Revenue Analytics accurately counts 3 sold and 2 restocked from Customer A
        self.client.force_authenticate(user=self.owner)
        rev_res = self.client.get(self.revenue_url, {'period': 'all'})
        self.assertEqual(rev_res.status_code, status.HTTP_200_OK)
        self.assertEqual(rev_res.data['total_revenue'], 3000.00)
        self.assertEqual(rev_res.data['items_sold_count'], 3)
        self.assertEqual(rev_res.data['items_restocked_count'], 2)


class ProductSortAndFilterTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.products_url = reverse('product-list-create')
        self.owner = User.objects.create_user(
            username='owner_sort',
            email='owner_sort@example.com',
            password='Password123!',
            role=UserRole.STORE_OWNER,
            is_active=True
        )
        Product.objects.create(created_by=self.owner, name='Zara Linen Shirt', price=1800, category='Men', size_m=4)
        Product.objects.create(created_by=self.owner, name='Alpha Cotton Tee', price=700, category='Men', size_m=6)
        Product.objects.create(created_by=self.owner, name='Metro Denim Jacket', price=3200, category='Women', size_m=2)

    def test_sort_and_price_range_filtering(self):
        # Price low to high
        res_asc = self.client.get(self.products_url, {'sort': 'price_asc'})
        self.assertEqual(res_asc.status_code, status.HTTP_200_OK)
        self.assertEqual([p['name'] for p in res_asc.data], ['Alpha Cotton Tee', 'Zara Linen Shirt', 'Metro Denim Jacket'])

        # Price high to low
        res_desc = self.client.get(self.products_url, {'sort': 'price_desc'})
        self.assertEqual(res_desc.status_code, status.HTTP_200_OK)
        self.assertEqual([p['name'] for p in res_desc.data], ['Metro Denim Jacket', 'Zara Linen Shirt', 'Alpha Cotton Tee'])

        # Alphabetical A to Z
        res_az = self.client.get(self.products_url, {'sort': 'name_asc'})
        self.assertEqual(res_az.status_code, status.HTTP_200_OK)
        self.assertEqual([p['name'] for p in res_az.data], ['Alpha Cotton Tee', 'Metro Denim Jacket', 'Zara Linen Shirt'])

        # Alphabetical Z to A + price range
        res_range = self.client.get(self.products_url, {'min_price': 1000, 'max_price': 2500, 'sort': 'name_desc'})
        self.assertEqual(res_range.status_code, status.HTTP_200_OK)
        self.assertEqual(len(res_range.data), 1)
        self.assertEqual(res_range.data[0]['name'], 'Zara Linen Shirt')


class SizeExchangeTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.orders_url = reverse('order-list-create')
        self.owner = User.objects.create_user(
            username='owner_swap',
            email='owner_swap@example.com',
            password='Password123!',
            role=UserRole.STORE_OWNER,
            is_active=True,
        )
        self.customer = User.objects.create_user(
            username='cust_swap',
            email='cust_swap@example.com',
            password='Password123!',
            role=UserRole.CUSTOMER,
            is_active=True,
        )
        self.product = Product.objects.create(
            created_by=self.owner,
            name='Classic Oxford Shirt',
            price=1200,
            category='Men',
            size_s=2,
            size_m=5,
            size_l=4,
            size_xl=1,
        )

    def test_instant_full_size_exchange(self):
        self.client.force_authenticate(user=self.customer)
        create_res = self.client.post(
            self.orders_url,
            {'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 2}]},
            format='json',
        )
        self.assertEqual(create_res.status_code, status.HTTP_201_CREATED)
        order_id = create_res.data['order']['id']
        item_id = create_res.data['order']['items'][0]['id']

        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 3)
        self.assertEqual(self.product.size_l, 4)

        self.client.force_authenticate(user=self.owner)
        swap_res = self.client.post(
            reverse('order-size-exchange', kwargs={'pk': order_id}),
            {'item_id': item_id, 'new_size': 'L', 'exchange_qty': 2, 'mode': 'instant'},
            format='json',
        )
        self.assertEqual(swap_res.status_code, status.HTTP_200_OK)
        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 5)
        self.assertEqual(self.product.size_l, 2)

        updated_item = swap_res.data['items'][0]
        self.assertEqual(updated_item['size'], 'L')
        self.assertEqual(updated_item['quantity'], 2)
        self.assertEqual(updated_item['exchanged_from_size'], 'M')
        self.assertEqual(updated_item['all_size_stocks']['L'], 2)

    def test_instant_partial_size_exchange_splits_and_merges(self):
        self.client.force_authenticate(user=self.customer)
        create_res = self.client.post(
            self.orders_url,
            {
                'items': [
                    {'product_id': self.product.id, 'size': 'M', 'quantity': 3},
                    {'product_id': self.product.id, 'size': 'L', 'quantity': 1},
                ]
            },
            format='json',
        )
        self.assertEqual(create_res.status_code, status.HTTP_201_CREATED)
        order_id = create_res.data['order']['id']
        item_m = next(it for it in create_res.data['order']['items'] if it['size'] == 'M')

        self.client.force_authenticate(user=self.owner)
        swap_res = self.client.post(
            reverse('order-size-exchange', kwargs={'pk': order_id}),
            {'item_id': item_m['id'], 'new_size': 'L', 'exchange_qty': 1, 'mode': 'instant'},
            format='json',
        )
        self.assertEqual(swap_res.status_code, status.HTTP_200_OK)
        self.product.refresh_from_db()
        # Start M=5 -> reserve 3 -> 2 -> swap 1 M->L -> M=3
        # Start L=4 -> reserve 1 -> 3 -> swap 1 M->L -> L=2
        self.assertEqual(self.product.size_m, 3)
        self.assertEqual(self.product.size_l, 2)

        items = swap_res.data['items']
        self.assertEqual(len(items), 2)
        res_m = next(it for it in items if it['size'] == 'M')
        res_l = next(it for it in items if it['size'] == 'L')
        self.assertEqual(res_m['quantity'], 2)
        self.assertEqual(res_l['quantity'], 2)
        self.assertEqual(res_l['exchanged_from_size'], 'M')

    def test_propose_exchange_approve_and_complete(self):
        self.client.force_authenticate(user=self.customer)
        create_res = self.client.post(
            self.orders_url,
            {'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 2}]},
            format='json',
        )
        order_id = create_res.data['order']['id']
        item_id = create_res.data['order']['items'][0]['id']

        self.client.force_authenticate(user=self.owner)
        prop_res = self.client.post(
            reverse('order-size-exchange', kwargs={'pk': order_id}),
            {'item_id': item_id, 'new_size': 'L', 'exchange_qty': 1, 'mode': 'propose'},
            format='json',
        )
        self.assertEqual(prop_res.status_code, status.HTTP_200_OK)
        self.product.refresh_from_db()
        # Size M stays held (3), Size L gets pre-held (4 -> 3)
        self.assertEqual(self.product.size_m, 3)
        self.assertEqual(self.product.size_l, 3)
        self.assertEqual(prop_res.data['items'][0]['pending_exchange_status'], ExchangeApprovalStatus.PENDING)
        self.assertEqual(prop_res.data['items'][0]['pending_exchange_size'], 'L')
        self.assertEqual(prop_res.data['items'][0]['pending_exchange_qty'], 1)

        # Completing while proposal is pending must be blocked
        blocked_comp = self.client.patch(
            reverse('order-detail', kwargs={'pk': order_id}),
            {'status': OrderStatus.COMPLETED},
            format='json',
        )
        self.assertEqual(blocked_comp.status_code, status.HTTP_400_BAD_REQUEST)

        # Customer approves proposal -> Size M returned (+1 -> 4), Size L remains 3 (not double-deducted)
        self.client.force_authenticate(user=self.customer)
        approve_res = self.client.post(
            reverse('order-respond-exchange', kwargs={'pk': order_id}),
            {'item_id': item_id, 'decision': 'approve'},
            format='json',
        )
        self.assertEqual(approve_res.status_code, status.HTTP_200_OK)
        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 4)
        self.assertEqual(self.product.size_l, 3)
        self.assertEqual(len(approve_res.data['items']), 2)

        # Owner can now complete checkout cleanly
        self.client.force_authenticate(user=self.owner)
        comp_res = self.client.patch(
            reverse('order-detail', kwargs={'pk': order_id}),
            {'status': OrderStatus.COMPLETED},
            format='json',
        )
        self.assertEqual(comp_res.status_code, status.HTTP_200_OK)
        self.assertEqual(float(comp_res.data['final_price']), 2400.00)

    def test_propose_cancel_and_owner_withdraw_and_expiry_release_holds(self):
        # 1. Customer places order, owner proposes, owner cancels proposal -> pre-held stock restored
        self.client.force_authenticate(user=self.customer)
        res1 = self.client.post(
            self.orders_url,
            {'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 2}]},
            format='json',
        )
        ord1_id = res1.data['order']['id']
        it1_id = res1.data['order']['items'][0]['id']

        self.client.force_authenticate(user=self.owner)
        self.client.post(
            reverse('order-size-exchange', kwargs={'pk': ord1_id}),
            {'item_id': it1_id, 'new_size': 'L', 'exchange_qty': 1, 'mode': 'propose'},
            format='json',
        )
        self.product.refresh_from_db()
        self.assertEqual(self.product.size_l, 3)

        cancel_prop = self.client.post(
            reverse('order-size-exchange', kwargs={'pk': ord1_id}),
            {'item_id': it1_id, 'mode': 'cancel_proposal'},
            format='json',
        )
        self.assertEqual(cancel_prop.status_code, status.HTTP_200_OK)
        self.product.refresh_from_db()
        self.assertEqual(self.product.size_l, 4)
        self.assertEqual(cancel_prop.data['items'][0]['pending_exchange_status'], ExchangeApprovalStatus.NONE)

        # 2. Owner proposes again, customer clicks Cancel Request -> order cancelled & BOTH M and L restored
        self.client.post(
            reverse('order-size-exchange', kwargs={'pk': ord1_id}),
            {'item_id': it1_id, 'new_size': 'L', 'exchange_qty': 1, 'mode': 'propose'},
            format='json',
        )
        self.client.force_authenticate(user=self.customer)
        cust_cancel = self.client.post(
            reverse('order-respond-exchange', kwargs={'pk': ord1_id}),
            {'item_id': it1_id, 'decision': 'cancel_order'},
            format='json',
        )
        self.assertEqual(cust_cancel.status_code, status.HTTP_200_OK)
        self.assertEqual(cust_cancel.data['status'], OrderStatus.CANCELLED)
        self.assertEqual(float(cust_cancel.data['final_price']), 0.00)
        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 5)
        self.assertEqual(self.product.size_l, 4)

        # 3. Overdue expiry on an active Ready order with a pending proposal restores BOTH sizes
        res2 = self.client.post(
            self.orders_url,
            {'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 2}]},
            format='json',
        )
        ord2_id = res2.data['order']['id']
        it2_id = res2.data['order']['items'][0]['id']

        self.client.force_authenticate(user=self.owner)
        self.client.patch(
            reverse('order-detail', kwargs={'pk': ord2_id}),
            {'status': OrderStatus.READY},
            format='json',
        )
        self.client.post(
            reverse('order-size-exchange', kwargs={'pk': ord2_id}),
            {'item_id': it2_id, 'new_size': 'L', 'exchange_qty': 1, 'mode': 'propose'},
            format='json',
        )
        Order.objects.filter(id=ord2_id).update(expires_at=timezone.now() - timedelta(minutes=5))
        expire_overdue_orders()

        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 5)
        self.assertEqual(self.product.size_l, 4)
        self.assertEqual(Order.objects.get(id=ord2_id).status, OrderStatus.CANCELLED)

    def test_completed_and_cancelled_orders_cannot_be_reopened(self):
        self.client.force_authenticate(user=self.customer)
        res = self.client.post(
            self.orders_url,
            {'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 1}]},
            format='json',
        )
        ord_id = res.data['order']['id']
        item_id = res.data['order']['items'][0]['id']

        # Cancel order (sets final_price = 0.00 & restocks M)
        self.client.force_authenticate(user=self.owner)
        cancel_res = self.client.patch(
            reverse('order-detail', kwargs={'pk': ord_id}),
            {'status': OrderStatus.CANCELLED},
            format='json',
        )
        self.assertEqual(cancel_res.status_code, status.HTTP_200_OK)
        self.assertEqual(float(cancel_res.data['final_price']), 0.00)

        # Attempt to reopen Cancelled order back to Accepted -> blocked (HTTP 400)
        reopen_res = self.client.patch(
            reverse('order-detail', kwargs={'pk': ord_id}),
            {'status': OrderStatus.ACCEPTED},
            format='json',
        )
        self.assertEqual(reopen_res.status_code, status.HTTP_400_BAD_REQUEST)
        self.product.refresh_from_db()
        self.assertEqual(self.product.size_m, 5)

        # Size exchange on Cancelled order -> also blocked (HTTP 400)
        swap_res = self.client.post(
            reverse('order-size-exchange', kwargs={'pk': ord_id}),
            {'item_id': item_id, 'new_size': 'L', 'exchange_qty': 1, 'mode': 'instant'},
            format='json',
        )
        self.assertEqual(swap_res.status_code, status.HTTP_400_BAD_REQUEST)

        # Complete a fresh order -> attempting to reopen Completed order back to Ready is also blocked
        self.client.force_authenticate(user=self.customer)
        res2 = self.client.post(
            self.orders_url,
            {'items': [{'product_id': self.product.id, 'size': 'M', 'quantity': 1}]},
            format='json',
        )
        ord2_id = res2.data['order']['id']
        self.client.force_authenticate(user=self.owner)
        comp_res = self.client.patch(
            reverse('order-detail', kwargs={'pk': ord2_id}),
            {'status': OrderStatus.COMPLETED},
            format='json',
        )
        self.assertEqual(comp_res.status_code, status.HTTP_200_OK)

        reopen_comp = self.client.patch(
            reverse('order-detail', kwargs={'pk': ord2_id}),
            {'status': OrderStatus.READY},
            format='json',
        )
        self.assertEqual(reopen_comp.status_code, status.HTTP_400_BAD_REQUEST)










