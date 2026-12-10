from django.db import models
from django.contrib.auth.models import AbstractUser

class UserRole(models.TextChoices):
    CUSTOMER = 'customer', 'Customer'
    STORE_OWNER = 'store_owner', 'Store Owner'

class User(AbstractUser):
    email = models.EmailField(unique=True)
    role = models.CharField(
        max_length=20,
        choices=UserRole.choices,
        default=UserRole.CUSTOMER
    )
    phone_number = models.CharField(max_length=15, blank=True, null=True)

    def __str__(self):
        return f"{self.username} ({self.get_role_display()})"


class ProductCategory(models.TextChoices):
    MEN = 'Men', 'Men'
    WOMEN = 'Women', 'Women'


class Product(models.Model):
    """
    Product Model:
    Stores product details, image file path, and inventory counts per size as dedicated columns.
    """
    name = models.CharField(max_length=255)
    category = models.CharField(
        max_length=20,
        choices=ProductCategory.choices,
        default=ProductCategory.MEN
    )
    price = models.DecimalField(max_digits=10, decimal_places=2)
    original_price = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True, help_text="Original / MRP price for sale discounts")
    image = models.ImageField(upload_to='products/', null=True, blank=True)

    # Size inventory counts (Each size is a column as requested)
    size_s = models.PositiveIntegerField(default=0, help_text="Available stock for Size S")
    size_m = models.PositiveIntegerField(default=0, help_text="Available stock for Size M")
    size_l = models.PositiveIntegerField(default=0, help_text="Available stock for Size L")
    size_xl = models.PositiveIntegerField(default=0, help_text="Available stock for Size XL")

    created_by = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name='products'
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"{self.name} ({self.category}) - ₹{self.price}"

    @property
    def total_stock(self):
        """Calculates total remaining items across all sizes."""
        return self.size_s + self.size_m + self.size_l + self.size_xl


class OrderStatus(models.TextChoices):
    PENDING = 'Pending', 'Pending'
    ACCEPTED = 'Accepted', 'Accepted'
    READY = 'Ready for Pickup', 'Ready for Pickup'
    COMPLETED = 'Completed', 'Completed'
    CANCELLED = 'Cancelled', 'Cancelled'


class Order(models.Model):
    """
    Order Model (Customer Bag It Request):
    Tracks incoming requests from customers for store owners to review.
    """
    customer = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name='orders'
    )
    total_price = models.DecimalField(max_digits=10, decimal_places=2, default=0.00)
    final_price = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True, help_text="Final bill value after unpurchased items are restocked")
    status = models.CharField(
        max_length=30,
        choices=OrderStatus.choices,
        default=OrderStatus.PENDING
    )
    ready_at = models.DateTimeField(null=True, blank=True, help_text="Timestamp when order was marked Ready for Pickup")
    expires_at = models.DateTimeField(null=True, blank=True, help_text="Deadline for customer trial before auto-cancellation")
    is_deadline_updated = models.BooleanField(default=False, help_text="Indicates whether trial hold duration/deadline was updated by store owner")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"Order #{self.id} by {self.customer.username} - {self.status}"


class OrderItemStatus(models.TextChoices):
    RESERVED = 'reserved', 'Reserved'
    PURCHASED = 'purchased', 'Purchased'
    PARTIALLY_PURCHASED = 'partially_purchased', 'Partially Purchased'
    RESTOCKED = 'restocked', 'Restocked'


class ExchangeApprovalStatus(models.TextChoices):
    NONE = 'none', 'None'
    PENDING = 'pending', 'Pending Customer Approval'
    APPROVED = 'approved', 'Approved'
    DECLINED = 'declined', 'Declined'


class OrderItem(models.Model):
    """
    OrderItem Model:
    Individual product line-items within a Bag It request.
    """
    order = models.ForeignKey(
        Order,
        on_delete=models.CASCADE,
        related_name='items'
    )
    product = models.ForeignKey(
        Product,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='order_items'
    )
    product_name = models.CharField(max_length=255, blank=True, default='')
    product_category = models.CharField(max_length=20, blank=True, default='')
    product_image_url = models.CharField(max_length=500, blank=True, default='', null=True)
    size = models.CharField(max_length=5)  # 'S', 'M', 'L', 'XL'
    quantity = models.PositiveIntegerField(default=1)
    purchased_quantity = models.PositiveIntegerField(
        null=True,
        blank=True,
        help_text="Number of units actually purchased by customer upon completion"
    )
    restocked_quantity = models.PositiveIntegerField(
        default=0,
        help_text="Number of unpurchased units already returned to product inventory"
    )
    price = models.DecimalField(max_digits=10, decimal_places=2)
    status = models.CharField(
        max_length=25,
        choices=OrderItemStatus.choices,
        default=OrderItemStatus.RESERVED
    )
    is_restocked = models.BooleanField(
        default=False,
        help_text="Flag to indicate whether unpurchased item stock was returned to inventory"
    )
    exchanged_from_size = models.CharField(
        max_length=5,
        blank=True,
        default='',
        help_text="Original size before store-owner size exchange"
    )
    pending_exchange_size = models.CharField(
        max_length=5,
        blank=True,
        default='',
        help_text="Proposed new size awaiting customer approval"
    )
    pending_exchange_qty = models.PositiveIntegerField(
        default=0,
        help_text="Units held for a proposed size exchange"
    )
    pending_exchange_status = models.CharField(
        max_length=15,
        choices=ExchangeApprovalStatus.choices,
        default=ExchangeApprovalStatus.NONE,
        help_text="Approval state for a remote size exchange proposal"
    )

    @property
    def effective_purchased_quantity(self):
        if self.purchased_quantity is not None:
            return min(self.quantity, max(0, self.purchased_quantity))
        if self.status == OrderItemStatus.RESTOCKED or self.is_restocked:
            return 0
        return self.quantity

    @property
    def effective_restocked_quantity(self):
        if self.purchased_quantity is not None:
            return max(0, self.quantity - self.effective_purchased_quantity)
        if self.restocked_quantity > 0:
            return min(self.quantity, self.restocked_quantity)
        if self.status == OrderItemStatus.RESTOCKED or self.is_restocked:
            return self.quantity
        return 0

    def __str__(self):
        name = self.product.name if self.product else (self.product_name or "Deleted Product")
        return f"{name} (Size: {self.size}, Qty: {self.quantity}, Status: {self.status})"


class OTPPurpose(models.TextChoices):
    EMAIL_VERIFICATION = 'email_verification', 'Email Verification'
    STORE_LOGIN = 'store_login', 'Store Owner Login'
    PASSWORD_RESET = 'password_reset', 'Password Reset'


class EmailOTP(models.Model):
    user = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name='email_otps'
    )
    code = models.CharField(max_length=6)
    purpose = models.CharField(
        max_length=30,
        choices=OTPPurpose.choices,
        default=OTPPurpose.STORE_LOGIN
    )
    expires_at = models.DateTimeField()
    is_used = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at']

    def __str__(self):
        return f"OTP for {self.user.email} ({self.purpose}) - Used: {self.is_used}"


class TrialDurationUnit(models.TextChoices):
    MINUTES = 'minutes', 'Minutes'
    HOURS = 'hours', 'Hours'


class StoreConfiguration(models.Model):
    """
    Store Configuration Model:
    Allows Store Owner to dynamically configure store policies such as
    trial hold reservation window in minutes or hours, plus store location details.
    """
    owner = models.OneToOneField(
        User,
        on_delete=models.CASCADE,
        related_name='store_config'
    )
    store_name = models.CharField(
        max_length=255,
        default="TryWise Fashion Studio & Trial Store",
        blank=True
    )
    address = models.TextField(
        default="100 Feet Road, HAL 2nd Stage, Indiranagar, Bengaluru, Karnataka 560038",
        blank=True
    )
    landmark = models.CharField(
        max_length=255,
        default="Near Indiranagar Metro Station (Metro Pillar 84)",
        blank=True
    )
    hours = models.CharField(
        max_length=255,
        default="Monday – Sunday: 10:00 AM – 9:00 PM (Daily)",
        blank=True
    )
    phone = models.CharField(
        max_length=50,
        default="+91 98765 43210",
        blank=True
    )
    email = models.EmailField(
        default="support@trywise.shop",
        blank=True
    )
    trial_duration_value = models.PositiveIntegerField(
        default=24,
        help_text="Hold duration value (e.g. 2, 24, 30)"
    )
    trial_duration_unit = models.CharField(
        max_length=10,
        choices=TrialDurationUnit.choices,
        default=TrialDurationUnit.HOURS,
        help_text="Unit for trial duration ('minutes' or 'hours')"
    )
    updated_at = models.DateTimeField(auto_now=True)

    def get_duration_delta(self):
        """Returns timedelta according to configured value and unit."""
        from datetime import timedelta
        if self.trial_duration_unit == TrialDurationUnit.MINUTES:
            return timedelta(minutes=float(self.trial_duration_value))
        return timedelta(hours=float(self.trial_duration_value))

    def __str__(self):
        return f"StoreConfig for {self.owner.username}: {self.trial_duration_value} {self.trial_duration_unit}"


class CustomerCartItem(models.Model):
    """
    Persistent Cloud Cart for authenticated customers (Approach A).
    Enables customers to add items to their bag on one device (e.g. desktop),
    and view/manage/reserve them when logging in from any other device (e.g. mobile).
    """
    customer = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name='cart_items'
    )
    product = models.ForeignKey(
        Product,
        on_delete=models.CASCADE,
        related_name='in_carts'
    )
    size = models.CharField(max_length=5)  # 'S', 'M', 'L', 'XL'
    quantity = models.PositiveIntegerField(default=1)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        unique_together = ('customer', 'product', 'size')
        ordering = ['-updated_at']

    def __str__(self):
        return f"{self.customer.username} - {self.product.name} ({self.size} x {self.quantity})"




