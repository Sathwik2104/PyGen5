import logging
import random
import json
import re
import urllib.request
from datetime import timedelta

from django.conf import settings
from django.contrib.auth import authenticate, get_user_model
from django.core import signing
from django.db import transaction
from django.db.models import Sum, Q
from django.db.models.functions import Lower
from django.db.models.deletion import ProtectedError
from django.utils import timezone
from rest_framework import permissions, status
from rest_framework.parsers import FormParser, JSONParser, MultiPartParser
from rest_framework.response import Response
from rest_framework.views import APIView
from rest_framework_simplejwt.tokens import RefreshToken

from .emails import (
    send_new_order_email_to_owners,
    send_order_accepted_email_to_customer,
    send_order_deadline_updated_email_to_customer,
    send_order_expired_email_to_customer,
    send_order_ready_email_to_customer,
    send_password_reset_otp_email,
    send_registration_otp_email,
    send_size_exchange_proposal_email_to_customer,
    send_size_exchange_response_email_to_owners,
    send_store_login_otp_email,
    send_welcome_registration_email
)
from .models import (
    EmailOTP,
    ExchangeApprovalStatus,
    Order,
    OrderItem,
    OrderItemStatus,
    OrderStatus,
    OTPPurpose,
    Product,
    UserRole,
    StoreConfiguration,
    TrialDurationUnit,
    CustomerCartItem,
)
from .serializers import (
    AddCartItemInputSerializer,
    CreateOrderSerializer,
    CustomerCartItemSerializer,
    CustomerExchangeResponseSerializer,
    ForgotPasswordRequestSerializer,
    LoginSerializer,
    OrderSerializer,
    ProductSerializer,
    RegisterSerializer,
    ResetPasswordSerializer,
    SizeExchangeInputSerializer,
    StoreConfigurationSerializer,
    UpdateOrderInputSerializer,
    UserSerializer,
    VerifyOTPSerializer,
)

logger = logging.getLogger(__name__)
User = get_user_model()


# ==============================================================================
# TOKEN & OTP HELPERS
# ==============================================================================

def get_tokens_for_user(user):
    refresh = RefreshToken.for_user(user)
    return {
        'refresh': str(refresh),
        'access': str(refresh.access_token),
    }


_REGISTRATION_STORE = {}


def make_temp_token(user_id):
    """Generates a cryptographically signed temporary token containing user_id."""
    return signing.dumps({'user_id': user_id}, salt='trywise_otp_salt')


def read_temp_token(token, max_age=900):
    """Decodes user_id from temporary signed token (valid for 15 minutes)."""
    try:
        data = signing.loads(token, salt='trywise_otp_salt', max_age=max_age)
        return data.get('user_id')
    except Exception:
        return None


def make_registration_token(reg_data):
    """Generates a cryptographically signed temporary token holding pending registration data."""
    return signing.dumps(reg_data, salt='trywise_reg_salt')


def read_registration_token(token, max_age=900):
    """Decodes registration payload from temporary signed token (valid for 15 minutes)."""
    try:
        return signing.loads(token, salt='trywise_reg_salt', max_age=max_age)
    except Exception:
        return None


def generate_and_send_otp(user, purpose):
    """
    Generates a 6-digit numeric OTP, stores it with expiry,
    invalidates previous unused OTPs for the same purpose, and emails it.
    """
    code = f"{random.randint(100000, 999999)}"
    expiry_mins = 5 if purpose == OTPPurpose.STORE_LOGIN else 10
    expires_at = timezone.now() + timedelta(minutes=expiry_mins)

    # Invalidate previous unused OTPs for this user and purpose
    EmailOTP.objects.filter(user=user, purpose=purpose, is_used=False).update(is_used=True)

    EmailOTP.objects.create(
        user=user,
        code=code,
        purpose=purpose,
        expires_at=expires_at
    )

    print(f"\n>> [TRYWISE OTP CODE] For {user.username} ({user.email}) [{purpose}]: {code} <<\n")

    if purpose == OTPPurpose.EMAIL_VERIFICATION:
        send_registration_otp_email(user, code)
    elif purpose == OTPPurpose.STORE_LOGIN:
        send_store_login_otp_email(user, code)
    elif purpose == OTPPurpose.PASSWORD_RESET:
        send_password_reset_otp_email(user, code)

    return code


# ==============================================================================
# AUTHENTICATION & OTP VIEWS
# ==============================================================================

class RegisterView(APIView):
    """
    POST: Pre-registers a Customer or Store Owner without creating a database row.
    Validates form data, generates 6-digit Email OTP, and delivers it via email.
    The account is only created in the database once the OTP is successfully verified!
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        serializer = RegisterSerializer(data=request.data)
        if serializer.is_valid():
            val_data = serializer.validated_data
            full_name = val_data.get('full_name', '')
            first_name = ''
            last_name = ''
            if full_name:
                name_parts = full_name.strip().split(' ', 1)
                first_name = name_parts[0]
                if len(name_parts) > 1:
                    last_name = name_parts[1]

            email = val_data['email'].strip().lower()
            username = val_data.get('username') or email.split('@')[0]
            role = val_data.get('role', UserRole.CUSTOMER)
            phone_number = val_data.get('phone_number', '')
            raw_password = val_data['password']

            # Double check existing user
            if User.objects.filter(email__iexact=email).exists():
                return Response({'email': ['An account with this email already exists.']}, status=status.HTTP_400_BAD_REQUEST)

            code = f"{random.randint(100000, 999999)}"
            expires_at = (timezone.now() + timedelta(minutes=10)).timestamp()

            reg_payload = {
                'username': username,
                'email': email,
                'first_name': first_name,
                'last_name': last_name,
                'role': role,
                'phone_number': phone_number,
                'password': raw_password,
                'otp': code,
                'expires_at': expires_at,
            }

            temp_token = make_registration_token(reg_payload)
            _REGISTRATION_STORE[email] = {
                'otp': code,
                'expires_at': expires_at,
                'reg_payload': reg_payload,
            }

            print(f"\n>> [TRYWISE REGISTRATION OTP] For {username} ({email}): {code} <<\n")

            # Dispatch registration OTP email
            send_registration_otp_email({'first_name': first_name, 'username': username, 'email': email, 'role': role}, code)

            return Response({
                'verification_required': True,
                'message': f"A 6-digit verification code has been sent to {email}.",
                'email': email,
                'role': role,
                'temp_token': temp_token,
            }, status=status.HTTP_201_CREATED)
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)


class VerifyRegistrationOTPView(APIView):
    """
    POST: Verifies 6-digit registration OTP, creates account in DB, and issues tokens.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        serializer = VerifyOTPSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        temp_token = serializer.validated_data['temp_token']
        otp = serializer.validated_data['otp'].strip()

        reg_data = read_registration_token(temp_token)
        if not reg_data:
            # Fallback for legacy token format
            user_id = read_temp_token(temp_token)
            if user_id:
                try:
                    legacy_user = User.objects.get(id=user_id)
                    otp_obj = EmailOTP.objects.filter(
                        user=legacy_user,
                        purpose=OTPPurpose.EMAIL_VERIFICATION,
                        code=otp,
                        is_used=False,
                        expires_at__gte=timezone.now()
                    ).first()
                    if otp_obj:
                        otp_obj.is_used = True
                        otp_obj.save(update_fields=['is_used'])
                        legacy_user.is_active = True
                        legacy_user.save(update_fields=['is_active'])
                        send_welcome_registration_email(legacy_user)
                        tokens = get_tokens_for_user(legacy_user)
                        return Response({
                            'message': 'Account verified and registered successfully!',
                            'user': UserSerializer(legacy_user).data,
                            'tokens': tokens,
                        }, status=status.HTTP_200_OK)
                except User.DoesNotExist:
                    pass

            return Response(
                {'detail': 'Verification session expired or invalid. Please try registering again.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        email = reg_data.get('email', '').lower()
        now_ts = timezone.now().timestamp()

        # Check in memory store or token for latest OTP and expiry
        cached = _REGISTRATION_STORE.get(email)
        valid_otp = cached['otp'] if cached else reg_data.get('otp')
        expires_at = cached['expires_at'] if cached else reg_data.get('expires_at', 0)

        if now_ts > expires_at:
            return Response(
                {'detail': 'Verification code has expired. Please request a new code.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        if valid_otp != otp:
            return Response(
                {'detail': 'Invalid verification code. Please check your email or resend code.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        # Ensure email not registered concurrently
        if User.objects.filter(email__iexact=email).exists():
            return Response(
                {'detail': 'An account with this email is already registered.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        # Single Store Owner Restriction check
        if reg_data.get('role') == UserRole.STORE_OWNER:
            if User.objects.filter(role=UserRole.STORE_OWNER).exists():
                return Response(
                    {'detail': 'Store owner registration is closed. Only a single authorized store owner is allowed.'},
                    status=status.HTTP_400_BAD_REQUEST
                )

        # Ensure username uniqueness
        base_username = reg_data['username']
        username = base_username
        counter = 1
        while User.objects.filter(username=username).exists():
            username = f"{base_username}{counter}"
            counter += 1

        # Create user in database (active upon creation)
        user = User.objects.create_user(
            username=username,
            email=reg_data['email'],
            password=reg_data['password'],
            first_name=reg_data.get('first_name', ''),
            last_name=reg_data.get('last_name', ''),
            role=reg_data.get('role', UserRole.CUSTOMER),
            phone_number=reg_data.get('phone_number', ''),
            is_active=True
        )

        # Clean up transient cache
        _REGISTRATION_STORE.pop(email, None)

        # Send welcome registration email
        send_welcome_registration_email(user)

        tokens = get_tokens_for_user(user)
        user_data = UserSerializer(user).data
        return Response({
            'message': 'Account verified and registered successfully!',
            'user': user_data,
            'tokens': tokens,
        }, status=status.HTTP_200_OK)


class ResendRegistrationOTPView(APIView):
    """
    POST: Resends registration verification OTP.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        temp_token = request.data.get('temp_token')
        if not temp_token:
            return Response({'detail': 'temp_token is required.'}, status=status.HTTP_400_BAD_REQUEST)

        reg_data = read_registration_token(temp_token)
        if reg_data:
            email = reg_data.get('email', '').lower()
            cached = _REGISTRATION_STORE.get(email)
            payload = cached.get('reg_payload', reg_data) if cached else reg_data

            new_code = f"{random.randint(100000, 999999)}"
            expires_at = (timezone.now() + timedelta(minutes=10)).timestamp()
            payload['otp'] = new_code
            payload['expires_at'] = expires_at

            new_temp_token = make_registration_token(payload)
            _REGISTRATION_STORE[email] = {
                'otp': new_code,
                'expires_at': expires_at,
                'reg_payload': payload,
            }

            print(f"\n>> [TRYWISE RESEND REGISTRATION OTP] For {payload.get('username')} ({email}): {new_code} <<\n")
            send_registration_otp_email(payload, new_code)
            return Response({
                'message': f"A new verification code has been sent to {email}.",
                'temp_token': new_temp_token,
            }, status=status.HTTP_200_OK)

        # Fallback for legacy token format (where user exists in DB)
        user_id = read_temp_token(temp_token)
        if user_id:
            try:
                user = User.objects.get(id=user_id)
                generate_and_send_otp(user, OTPPurpose.EMAIL_VERIFICATION)
                return Response({
                    'message': f"A new verification code has been sent to {user.email}."
                }, status=status.HTTP_200_OK)
            except User.DoesNotExist:
                pass

        return Response({'detail': 'Session expired. Please register again.'}, status=status.HTTP_400_BAD_REQUEST)


class LoginView(APIView):
    """
    POST: Login for Customer and Store Owner.
    - Customers: Direct login with tokens (Welcome/login email sent).
    - Store Owners: Sends 6-digit 2FA login OTP to email and requires OTP verification.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        serializer = LoginSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        email_or_username = serializer.validated_data['email_or_username'].strip()
        password = serializer.validated_data['password']

        user = None
        user_obj = None
        if '@' in email_or_username:
            try:
                user_obj = User.objects.get(email__iexact=email_or_username)
                user = authenticate(username=user_obj.username, password=password)
            except User.DoesNotExist:
                user = None
        else:
            try:
                user_obj = User.objects.get(username__iexact=email_or_username)
                user = authenticate(username=email_or_username, password=password)
            except User.DoesNotExist:
                user = None

        # Check if password is valid but account is not active (pending registration OTP)
        if user_obj and user_obj.check_password(password) and not user_obj.is_active:
            generate_and_send_otp(user_obj, OTPPurpose.EMAIL_VERIFICATION)
            return Response({
                'detail': 'Your account is pending email verification. A new code has been sent to your email.',
                'verification_required': True,
                'email': user_obj.email,
                'role': user_obj.role,
                'temp_token': make_temp_token(user_obj.id),
            }, status=status.HTTP_403_FORBIDDEN)

        if not user:
            return Response({'detail': 'Invalid email/username or password.'}, status=status.HTTP_401_UNAUTHORIZED)

        # STORE OWNER: Require 2FA Email OTP
        if user.role == UserRole.STORE_OWNER:
            generate_and_send_otp(user, OTPPurpose.STORE_LOGIN)
            temp_token = make_temp_token(user.id)

            # Mask email for privacy (e.g. j***@example.com)
            parts = user.email.split('@')
            user_part = parts[0]
            masked_user = (user_part[:2] + '***') if len(user_part) > 2 else (user_part[:1] + '***')
            email_hint = f"{masked_user}@{parts[1]}" if len(parts) > 1 else user.email

            return Response({
                'otp_required': True,
                'message': f"Store owner sign-in requires 2FA. A 6-digit code has been sent to {user.email}.",
                'email_hint': email_hint,
                'temp_token': temp_token,
            }, status=status.HTTP_200_OK)

        # CUSTOMER: Direct Login
        tokens = get_tokens_for_user(user)
        user_data = UserSerializer(user).data

        return Response({
            'message': 'Login successful',
            'user': user_data,
            'tokens': tokens,
        }, status=status.HTTP_200_OK)


class VerifyLoginOTPView(APIView):
    """
    POST: Verifies Store Owner 2FA login OTP and issues JWT tokens.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        serializer = VerifyOTPSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        temp_token = serializer.validated_data['temp_token']
        otp = serializer.validated_data['otp']

        user_id = read_temp_token(temp_token)
        if not user_id:
            return Response({'detail': 'Login session expired. Please sign in again.'}, status=status.HTTP_400_BAD_REQUEST)

        try:
            user = User.objects.get(id=user_id)
        except User.DoesNotExist:
            return Response({'detail': 'User not found.'}, status=status.HTTP_404_NOT_FOUND)

        otp_obj = EmailOTP.objects.filter(
            user=user,
            purpose=OTPPurpose.STORE_LOGIN,
            code=otp,
            is_used=False,
            expires_at__gte=timezone.now()
        ).first()

        if not otp_obj:
            return Response(
                {'detail': 'Invalid or expired login code. Please check your email or resend code.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        # Mark OTP as used
        otp_obj.is_used = True
        otp_obj.save(update_fields=['is_used'])

        tokens = get_tokens_for_user(user)
        user_data = UserSerializer(user).data
        return Response({
            'message': '2FA verification successful. Welcome back!',
            'user': user_data,
            'tokens': tokens,
        }, status=status.HTTP_200_OK)


class ResendLoginOTPView(APIView):
    """
    POST: Resends Store Owner 2FA login OTP.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        temp_token = request.data.get('temp_token')
        if not temp_token:
            return Response({'detail': 'temp_token is required.'}, status=status.HTTP_400_BAD_REQUEST)

        user_id = read_temp_token(temp_token)
        if not user_id:
            return Response({'detail': 'Session expired. Please log in again.'}, status=status.HTTP_400_BAD_REQUEST)

        try:
            user = User.objects.get(id=user_id)
        except User.DoesNotExist:
            return Response({'detail': 'User not found.'}, status=status.HTTP_404_NOT_FOUND)

        generate_and_send_otp(user, OTPPurpose.STORE_LOGIN)
        return Response({
            'message': f"A fresh 6-digit login code has been sent to {user.email}."
        }, status=status.HTTP_200_OK)


class GoogleLoginView(APIView):
    """
    POST: Authenticates or registers a Customer via verified Google ID token.
    Uses Google's official tokeninfo endpoint to verify token signature & audience.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        id_token = request.data.get('id_token', '').strip()
        if not id_token:
            return Response({'detail': 'Google ID token is required.'}, status=status.HTTP_400_BAD_REQUEST)

        # Validate token with Google's tokeninfo endpoint
        google_client_id = getattr(settings, 'GOOGLE_CLIENT_ID', '').strip()
        try:
            url = f"https://oauth2.googleapis.com/tokeninfo?id_token={id_token}"
            req = urllib.request.Request(
                url,
                headers={'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'}
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                token_info = json.loads(resp.read().decode('utf-8'))
        except urllib.error.HTTPError as e:
            err_body = e.read().decode('utf-8')
            logger.warning("Google token verification failed: %s", err_body)
            return Response({'detail': 'Invalid or expired Google token.'}, status=status.HTTP_400_BAD_REQUEST)
        except Exception as e:
            logger.exception("Error verifying Google token: %s", e)
            return Response({'detail': 'Failed to verify Google token.'}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

        # Audience check (if GOOGLE_CLIENT_ID configured)
        token_aud = token_info.get('aud')
        if google_client_id and token_aud != google_client_id:
            logger.warning("Google token audience mismatch: expected %s, got %s", google_client_id, token_aud)
            return Response({'detail': 'Google token audience mismatch.'}, status=status.HTTP_400_BAD_REQUEST)

        email = token_info.get('email', '').strip().lower()
        if not email:
            return Response({'detail': 'Email not provided by Google account.'}, status=status.HTTP_400_BAD_REQUEST)

        email_verified = token_info.get('email_verified') in [True, 'true', 'True']
        if not email_verified:
            return Response({'detail': 'Google email is not verified.'}, status=status.HTTP_400_BAD_REQUEST)

        # Find or create Customer
        user = User.objects.filter(email=email).first()

        if user:
            # If user already exists:
            # If user is a store owner, require standard 2FA login for security
            if user.role == UserRole.STORE_OWNER:
                return Response(
                    {'detail': 'Store owner accounts cannot use Google Sign-In. Please sign in with your email and password to complete 2FA verification.'},
                    status=status.HTTP_403_FORBIDDEN
                )
        else:
            # Create new customer
            given_name = token_info.get('given_name', '')
            family_name = token_info.get('family_name', '')
            base_username = email.split('@')[0]
            username = base_username
            counter = 1
            while User.objects.filter(username=username).exists():
                username = f"{base_username}{counter}"
                counter += 1

            user = User.objects.create(
                username=username,
                email=email,
                first_name=given_name,
                last_name=family_name,
                role=UserRole.CUSTOMER,
                is_active=True
            )
            user.set_unusable_password()
            user.save()

        # Issue JWT tokens
        tokens = get_tokens_for_user(user)
        user_data = UserSerializer(user).data

        return Response({
            'message': 'Google authentication successful',
            'user': user_data,
            'tokens': tokens,
        }, status=status.HTTP_200_OK)


class ForgotPasswordView(APIView):
    """
    POST: Initiates password reset by emailing a 6-digit reset code.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        serializer = ForgotPasswordRequestSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        email = serializer.validated_data['email']
        user = User.objects.filter(email__iexact=email).first()

        if not user:
            return Response(
                {'detail': 'This email address is not registered. Please register first.'},
                status=status.HTTP_404_NOT_FOUND
            )

        generate_and_send_otp(user, OTPPurpose.PASSWORD_RESET)

        return Response({
            'message': f"A 6-digit password reset code has been sent to {email}.",
            'email': email,
        }, status=status.HTTP_200_OK)


class ResetPasswordView(APIView):
    """
    POST: Verifies reset OTP and updates user's password.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        serializer = ResetPasswordSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        email = serializer.validated_data['email']
        otp = serializer.validated_data['otp']
        new_password = serializer.validated_data['new_password']

        user = User.objects.filter(email__iexact=email).first()
        if not user:
            return Response({'detail': 'Invalid email or reset code.'}, status=status.HTTP_400_BAD_REQUEST)

        otp_obj = EmailOTP.objects.filter(
            user=user,
            purpose=OTPPurpose.PASSWORD_RESET,
            code=otp,
            is_used=False,
            expires_at__gte=timezone.now()
        ).first()

        if not otp_obj:
            return Response({'detail': 'Invalid or expired password reset code.'}, status=status.HTTP_400_BAD_REQUEST)

        # Update password and mark OTP used
        user.set_password(new_password)
        user.save()

        otp_obj.is_used = True
        otp_obj.save(update_fields=['is_used'])

        return Response({
            'message': 'Your password has been reset successfully. Please log in with your new password.'
        }, status=status.HTTP_200_OK)


class UserProfileView(APIView):
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        serializer = UserSerializer(request.user)
        return Response(serializer.data, status=status.HTTP_200_OK)


# ==============================================================================
# PERMISSION CLASSES
# ==============================================================================

class IsStoreOwner(permissions.BasePermission):
    """Allows access only to authenticated store owners."""
    def has_permission(self, request, view):
        return bool(
            request.user and
            request.user.is_authenticated and
            request.user.role == UserRole.STORE_OWNER
        )


# ==============================================================================
# PRODUCT VIEWS
# ==============================================================================

class ProductListCreateView(APIView):
    """
    GET: List products (open to everyone; optional category filter).
    POST: Add new product with image and size stock (Store Owner only).
    """
    parser_classes = [MultiPartParser, FormParser, JSONParser]

    def get_permissions(self):
        if self.request.method == 'POST':
            return [permissions.IsAuthenticated(), IsStoreOwner()]
        return [permissions.AllowAny()]

    def get(self, request):
        category = request.query_params.get('category', None)
        search = request.query_params.get('search', '').strip()
        min_price = request.query_params.get('min_price', None)
        max_price = request.query_params.get('max_price', None)
        products = Product.objects.all()

        if category and category.lower() != 'all':
            products = products.annotate(
                cat_lower=Lower('category')
            ).filter(cat_lower=category.lower())

        if search:
            search_lower = search.lower()
            keywords = [w.strip() for w in search_lower.split() if w.strip()]
            products = products.annotate(
                name_lower=Lower('name'),
                cat_search_lower=Lower('category'),
            )
            for kw in keywords:
                products = products.filter(
                    Q(name_lower__contains=kw) | Q(cat_search_lower__contains=kw)
                )

        if min_price:
            try:
                products = products.filter(price__gte=float(min_price))
            except ValueError:
                pass

        if max_price:
            try:
                products = products.filter(price__lte=float(max_price))
            except ValueError:
                pass

        sort = request.query_params.get('sort', 'newest').strip().lower()
        if sort == 'price_asc':
            products = products.order_by('price', '-created_at')
        elif sort == 'price_desc':
            products = products.order_by('-price', '-created_at')
        elif sort == 'name_asc':
            products = products.order_by(Lower('name'), '-created_at')
        elif sort == 'name_desc':
            products = products.order_by(Lower('name').desc(), '-created_at')
        else:
            products = products.order_by('-created_at')

        serializer = ProductSerializer(products, many=True, context={'request': request})
        return Response(serializer.data, status=status.HTTP_200_OK)

    def post(self, request):
        serializer = ProductSerializer(data=request.data, context={'request': request})
        if serializer.is_valid():
            try:
                product = serializer.save(created_by=request.user)
                return Response(
                    ProductSerializer(product, context={'request': request}).data,
                    status=status.HTTP_201_CREATED
                )
            except Exception as e:
                logger.exception("Failed to create product: %s", e)
                return Response(
                    {'detail': f'Failed to create product: {str(e)}'},
                    status=status.HTTP_500_INTERNAL_SERVER_ERROR
                )
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)


class ProductDetailView(APIView):
    """
    GET: Retrieve single product.
    PATCH: Update product details, image, price, original_price, or stock (Store Owner only).
           When price is updated, all active customer requests (Pending, Accepted, Ready)
           are automatically synced with the new price and total.
    DELETE: Remove product (Store Owner only; blocked if active requests exist).
    """
    parser_classes = [MultiPartParser, FormParser, JSONParser]

    def get_permissions(self):
        if self.request.method in ['PATCH', 'PUT', 'DELETE']:
            return [permissions.IsAuthenticated(), IsStoreOwner()]
        return [permissions.AllowAny()]

    def get_object(self, pk):
        try:
            return Product.objects.get(pk=pk)
        except Product.DoesNotExist:
            return None

    def get(self, request, pk):
        product = self.get_object(pk)
        if not product:
            return Response({'detail': 'Product not found.'}, status=status.HTTP_404_NOT_FOUND)
        serializer = ProductSerializer(product, context={'request': request})
        return Response(serializer.data, status=status.HTTP_200_OK)

    def patch(self, request, pk):
        product = self.get_object(pk)
        if not product:
            return Response({'detail': 'Product not found.'}, status=status.HTTP_404_NOT_FOUND)

        old_price = product.price

        serializer = ProductSerializer(
            product,
            data=request.data,
            partial=True,
            context={'request': request}
        )
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        try:
            with transaction.atomic():
                updated_product = serializer.save()
                new_price = updated_product.price

                # If the price changed, automatically propagate to active Bag It requests
                if new_price != old_price:
                    active_orders = Order.objects.filter(
                        status__in=[OrderStatus.PENDING, OrderStatus.ACCEPTED, OrderStatus.READY],
                        items__product=updated_product
                    ).distinct()

                    for order in active_orders:
                        # Update line-item price for this product
                        order.items.filter(product=updated_product).update(price=new_price)
                        # Recalculate order total price
                        new_order_total = sum(item.price * item.quantity for item in order.items.all())
                        order.total_price = new_order_total
                        order.save(update_fields=['total_price', 'updated_at'])

            return Response(ProductSerializer(updated_product, context={'request': request}).data, status=status.HTTP_200_OK)
        except Exception as e:
            logger.exception("Failed to update product #%s: %s", pk, e)
            return Response(
                {'detail': f'Failed to update product: {str(e)}'},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR
            )

    def delete(self, request, pk):
        product = self.get_object(pk)
        if not product:
            return Response({'detail': 'Product not found.'}, status=status.HTTP_404_NOT_FOUND)

        # Check if there are active (in-progress) requests containing this product
        active_items = OrderItem.objects.filter(
            product=product
        ).exclude(
            order__status__in=[OrderStatus.COMPLETED, OrderStatus.CANCELLED]
        )

        if active_items.exists():
            active_statuses = sorted(list(set(active_items.values_list('order__status', flat=True))))
            status_text = ", ".join(active_statuses)
            return Response(
                {
                    'detail': (
                        f"Cannot delete '{product.name}' because it has active Bag It request(s) "
                        f"with status: {status_text}. "
                        f"Please change the request status to 'Completed' or 'Cancelled' first."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST
            )

        try:
            product.delete()
            return Response({'message': 'Product deleted successfully.'}, status=status.HTTP_204_NO_CONTENT)
        except ProtectedError:
            return Response(
                {'detail': 'Cannot delete product because it is protected by existing records.'},
                status=status.HTTP_400_BAD_REQUEST
            )


# ==============================================================================
# ORDER / BAG REQUEST VIEWS & AUTO-EXPIRATION
# ==============================================================================

SIZE_COL_MAP = {
    'S': 'size_s',
    'M': 'size_m',
    'L': 'size_l',
    'XL': 'size_xl',
}


def release_pending_exchange_hold(item, new_status=ExchangeApprovalStatus.NONE):
    """
    Returns temporarily held proposed-size stock back to inventory and clears pending exchange fields.
    Must be called inside transaction.atomic().
    """
    if (
        item.pending_exchange_status == ExchangeApprovalStatus.PENDING
        and item.pending_exchange_size
        and item.pending_exchange_qty > 0
    ):
        if item.product:
            prod = Product.objects.select_for_update().get(id=item.product.id)
            size_col = SIZE_COL_MAP.get(item.pending_exchange_size.upper())
            if size_col:
                current_qty = getattr(prod, size_col, 0)
                setattr(prod, size_col, current_qty + item.pending_exchange_qty)
                prod.save(update_fields=[size_col, 'updated_at'])

    if (
        item.pending_exchange_status != new_status
        or item.pending_exchange_size
        or item.pending_exchange_qty
    ):
        item.pending_exchange_size = ''
        item.pending_exchange_qty = 0
        item.pending_exchange_status = new_status
        item.save(update_fields=['pending_exchange_size', 'pending_exchange_qty', 'pending_exchange_status'])


def apply_size_exchange(order, item, new_size, exchange_qty, deduct_new_stock=True):
    """
    Executes a full or partial size exchange on an OrderItem inside transaction.atomic().
    - Returns `exchange_qty` units of `item.size` back to product stock.
    - Deducts `exchange_qty` from `new_size` if `deduct_new_stock=True` (instant swap).
    - Merges into an existing reserved line item of `new_size` if one already exists on the order,
      or splits a partial quantity into a new line item while preserving `exchanged_from_size`.
    """
    if not item.product:
        raise ValueError("Cannot exchange size because this product is no longer in the catalog.")

    old_size = item.size.upper()
    new_size = new_size.upper()
    if old_size == new_size:
        raise ValueError("New size must differ from the current size.")
    if exchange_qty < 1 or exchange_qty > item.quantity:
        raise ValueError(f"Exchange quantity must be between 1 and {item.quantity}.")

    prod = Product.objects.select_for_update().get(id=item.product.id)
    old_col = SIZE_COL_MAP.get(old_size)
    new_col = SIZE_COL_MAP.get(new_size)
    if not old_col or not new_col:
        raise ValueError("Invalid product size specified.")

    updated_prod_fields = ['updated_at']
    if deduct_new_stock:
        avail_new = getattr(prod, new_col, 0)
        if avail_new < exchange_qty:
            raise ValueError(f"Insufficient stock for Size {new_size}. Only {avail_new} available.")
        setattr(prod, new_col, avail_new - exchange_qty)
        updated_prod_fields.append(new_col)

    # Restore original size units back to store inventory
    setattr(prod, old_col, getattr(prod, old_col, 0) + exchange_qty)
    updated_prod_fields.append(old_col)
    prod.save(update_fields=list(dict.fromkeys(updated_prod_fields)))

    # Look for an existing active line item in `new_size` on the same order to merge cleanly
    target_item = order.items.select_for_update().filter(
        product=item.product,
        size=new_size,
        status=OrderItemStatus.RESERVED,
    ).exclude(id=item.id).exclude(pending_exchange_status=ExchangeApprovalStatus.PENDING).first()

    if exchange_qty == item.quantity:
        if target_item:
            target_item.quantity += exchange_qty
            if not target_item.exchanged_from_size:
                target_item.exchanged_from_size = old_size
            target_item.pending_exchange_status = ExchangeApprovalStatus.APPROVED
            target_item.save(update_fields=['quantity', 'exchanged_from_size', 'pending_exchange_status'])
            item.delete()
            result_item = target_item
        else:
            if not item.exchanged_from_size:
                item.exchanged_from_size = old_size
            item.size = new_size
            item.pending_exchange_size = ''
            item.pending_exchange_qty = 0
            item.pending_exchange_status = ExchangeApprovalStatus.APPROVED
            item.save(update_fields=[
                'size', 'exchanged_from_size', 'pending_exchange_size',
                'pending_exchange_qty', 'pending_exchange_status',
            ])
            result_item = item
    else:
        # Partial swap: reduce source item and merge/create target item
        item.quantity -= exchange_qty
        item.pending_exchange_size = ''
        item.pending_exchange_qty = 0
        item.pending_exchange_status = ExchangeApprovalStatus.NONE
        item.save(update_fields=[
            'quantity', 'pending_exchange_size', 'pending_exchange_qty', 'pending_exchange_status',
        ])

        if target_item:
            target_item.quantity += exchange_qty
            if not target_item.exchanged_from_size:
                target_item.exchanged_from_size = old_size
            target_item.pending_exchange_status = ExchangeApprovalStatus.APPROVED
            target_item.save(update_fields=['quantity', 'exchanged_from_size', 'pending_exchange_status'])
            result_item = target_item
        else:
            result_item = OrderItem.objects.create(
                order=order,
                product=item.product,
                product_name=item.product_name,
                product_category=item.product_category,
                product_image_url=item.product_image_url,
                size=new_size,
                quantity=exchange_qty,
                price=item.price,
                status=OrderItemStatus.RESERVED,
                is_restocked=False,
                exchanged_from_size=old_size,
                pending_exchange_status=ExchangeApprovalStatus.APPROVED,
            )

    order.total_price = sum((it.price * it.quantity) for it in order.items.all())
    order_fields = ['total_price', 'updated_at']
    if order.status in (OrderStatus.PENDING, OrderStatus.ACCEPTED, OrderStatus.READY) and order.final_price is not None:
        order.final_price = None
        order_fields.append('final_price')
    order.save(update_fields=order_fields)
    return result_item


def expire_overdue_orders():
    """
    Finds all orders in 'Ready for Pickup' whose 24-hour trial window (expires_at) has passed.
    Atomically:
      1. Restocks all unpurchased items back to product inventory per size.
      2. Updates order status to CANCELLED and final_price to 0.00.
      3. Dispatches expiration & cancellation notification to the customer.
    """
    now = timezone.now()
    overdue_orders = Order.objects.filter(
        status=OrderStatus.READY,
        expires_at__isnull=False,
        expires_at__lte=now
    )

    size_map = {
        'S': 'size_s',
        'M': 'size_m',
        'L': 'size_l',
        'XL': 'size_xl',
    }

    for overdue in overdue_orders:
        try:
            with transaction.atomic():
                ord_obj = Order.objects.select_for_update().get(id=overdue.id)
                if ord_obj.status != OrderStatus.READY:
                    continue

                for item in ord_obj.items.select_for_update():
                    release_pending_exchange_hold(item, new_status=ExchangeApprovalStatus.DECLINED)
                    already_restocked = (
                        item.restocked_quantity
                        if (item.restocked_quantity > 0 or item.purchased_quantity is not None)
                        else (item.quantity if item.is_restocked else 0)
                    )
                    restock_delta = max(0, item.quantity - already_restocked)
                    if restock_delta > 0 and item.product:
                        prod = Product.objects.select_for_update().get(id=item.product.id)
                        size_col = size_map.get(item.size.upper())
                        if size_col:
                            current_qty = getattr(prod, size_col, 0)
                            setattr(prod, size_col, current_qty + restock_delta)
                            prod.save(update_fields=[size_col, 'updated_at'])

                    item.purchased_quantity = 0
                    item.restocked_quantity = item.quantity
                    item.is_restocked = True
                    item.status = OrderItemStatus.RESTOCKED
                    item.save(update_fields=['purchased_quantity', 'restocked_quantity', 'is_restocked', 'status'])

                ord_obj.status = OrderStatus.CANCELLED
                ord_obj.final_price = 0.00
                ord_obj.save(update_fields=['status', 'final_price', 'updated_at'])

            try:
                send_order_expired_email_to_customer(ord_obj)
            except Exception as mail_err:
                logger.error(f"Failed to send expiration email for order #{ord_obj.id}: {mail_err}")

        except Exception as e:
            logger.error(f"Error auto-expiring order #{overdue.id}: {e}")


class OrderListCreateView(APIView):
    """
    GET:
      - If Store Owner: Retrieves all incoming customer Bag It requests.
      - If Customer: Retrieves their own placed Bag It requests.
      Automatically runs auto-expiration on overdue orders first.
    POST:
      - Customer places a Bag It request.
      - Atomically decrements stock count per size, creates order,
        and alerts store owners via email notification.
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        # Auto-expire overdue trial orders before returning lists
        expire_overdue_orders()

        if request.user.role == UserRole.STORE_OWNER:
            orders = Order.objects.all().prefetch_related('items__product')
        else:
            orders = Order.objects.filter(customer=request.user).prefetch_related('items__product')

        serializer = OrderSerializer(orders, many=True, context={'request': request})
        return Response(serializer.data, status=status.HTTP_200_OK)

    def post(self, request):
        serializer = CreateOrderSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        items_data = serializer.validated_data['items']

        size_map = {
            'S': 'size_s',
            'M': 'size_m',
            'L': 'size_l',
            'XL': 'size_xl',
        }

        try:
            with transaction.atomic():
                total_price = 0
                prepared_items = []

                for item in items_data:
                    prod_id = item['product_id']
                    size_key = item['size'].upper()
                    qty = item.get('quantity', 1)

                    if size_key not in size_map:
                        return Response(
                            {'detail': f"Invalid size '{size_key}'. Must be S, M, L, or XL."},
                            status=status.HTTP_400_BAD_REQUEST
                        )

                    size_field = size_map[size_key]

                    try:
                        product = Product.objects.select_for_update().get(id=prod_id)
                    except Product.DoesNotExist:
                        return Response(
                            {'detail': f"Product with ID {prod_id} does not exist."},
                            status=status.HTTP_400_BAD_REQUEST
                        )

                    current_stock = getattr(product, size_field, 0)
                    if current_stock < qty:
                        return Response(
                            {
                                'detail': (
                                    f"Sorry, '{product.name}' only has {current_stock} item(s) "
                                    f"left in Size {size_key}."
                                )
                            },
                            status=status.HTTP_400_BAD_REQUEST
                        )

                    # Decrement stock count
                    new_stock = current_stock - qty
                    setattr(product, size_field, new_stock)
                    product.save(update_fields=[size_field, 'updated_at'])

                    line_total = product.price * qty
                    total_price += line_total
                    prepared_items.append({
                        'product': product,
                        'size': size_key,
                        'quantity': qty,
                        'price': product.price,
                    })

                # Create Order
                order = Order.objects.create(
                    customer=request.user,
                    total_price=total_price,
                    status=OrderStatus.PENDING
                )

                # Create OrderItems
                for prep in prepared_items:
                    prod = prep['product']
                    img_url = prod.image.url if prod.image and hasattr(prod.image, 'url') else ''
                    OrderItem.objects.create(
                        order=order,
                        product=prod,
                        product_name=prod.name,
                        product_category=prod.category,
                        product_image_url=img_url,
                        size=prep['size'],
                        quantity=prep['quantity'],
                        price=prep['price'],
                        status=OrderItemStatus.RESERVED,
                        is_restocked=False
                    )

                # Clear persistent cloud cart upon successful order placement
                CustomerCartItem.objects.filter(customer=request.user).delete()

            # Send email alert to store owners
            try:
                send_new_order_email_to_owners(order)
            except Exception as mail_err:
                logger.error(f"Failed to dispatch store owner order email: {mail_err}")

            output_serializer = OrderSerializer(order, context={'request': request})
            return Response(
                {
                    'message': 'Bag It request submitted successfully!',
                    'order': output_serializer.data,
                },
                status=status.HTTP_201_CREATED
            )

        except Exception as e:
            logger.exception("Order placement error")
            return Response({'detail': str(e)}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


class OrderDetailView(APIView):
    """
    PATCH / PUT: Store Owner updates the order status (e.g. Accepted, Ready for Pickup, Completed, Cancelled).
    Supports partial-purchase checkout via 'item_actions':
      - Marks purchased vs restocked items.
      - Restocks unpurchased items atomically back into product inventory.
      - Recalculates final_price based strictly on items purchased.
      - When an order is Cancelled, all unpurchased items are automatically restocked!
    """
    permission_classes = [permissions.IsAuthenticated, IsStoreOwner]

    def put(self, request, pk):
        return self.patch(request, pk)

    def patch(self, request, pk):
        try:
            order = Order.objects.get(pk=pk)
        except Order.DoesNotExist:
            return Response({'detail': 'Order not found.'}, status=status.HTTP_404_NOT_FOUND)

        serializer = UpdateOrderInputSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        old_status = order.status
        if old_status in (OrderStatus.COMPLETED, OrderStatus.CANCELLED):
            return Response(
                {'detail': f"Request #{order.id} is already {old_status} and cannot be modified or reopened."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        new_status = serializer.validated_data.get('status', order.status)
        item_actions = serializer.validated_data.get('item_actions', [])

        size_map = {
            'S': 'size_s',
            'M': 'size_m',
            'L': 'size_l',
            'XL': 'size_xl',
        }

        try:
            with transaction.atomic():
                # Process item actions (e.g. bought all, partial quantity bought, or full restock)
                if item_actions:
                    for act in item_actions:
                        item_id = act['item_id']
                        action = act['action']
                        raw_purchased_qty = act.get('purchased_quantity')

                        try:
                            item = order.items.select_for_update().get(id=item_id)
                        except OrderItem.DoesNotExist:
                            continue

                        if raw_purchased_qty is not None:
                            target_purchased = max(0, min(item.quantity, int(raw_purchased_qty)))
                        elif action == 'restocked':
                            target_purchased = 0
                        else:
                            target_purchased = item.quantity

                        target_restocked = item.quantity - target_purchased
                        already_restocked = (
                            item.restocked_quantity
                            if (item.restocked_quantity > 0 or item.purchased_quantity is not None)
                            else (item.quantity if item.is_restocked else 0)
                        )
                        restock_delta = target_restocked - already_restocked

                        if restock_delta != 0 and item.product:
                            prod = Product.objects.select_for_update().get(id=item.product.id)
                            size_col = size_map.get(item.size.upper())
                            if size_col:
                                current_qty = getattr(prod, size_col, 0)
                                setattr(prod, size_col, max(0, current_qty + restock_delta))
                                prod.save(update_fields=[size_col, 'updated_at'])

                        item.purchased_quantity = target_purchased
                        item.restocked_quantity = target_restocked
                        item.is_restocked = target_restocked > 0
                        if target_purchased == 0:
                            item.status = OrderItemStatus.RESTOCKED
                        elif target_purchased < item.quantity:
                            item.status = OrderItemStatus.PARTIALLY_PURCHASED
                        else:
                            item.status = OrderItemStatus.PURCHASED
                        item.save(update_fields=['purchased_quantity', 'restocked_quantity', 'is_restocked', 'status'])

                # If status changed to CANCELLED: restock all remaining un-restocked units & release any pending exchange holds
                if new_status == OrderStatus.CANCELLED:
                    for item in order.items.select_for_update():
                        release_pending_exchange_hold(item, new_status=ExchangeApprovalStatus.DECLINED)
                        already_restocked = (
                            item.restocked_quantity
                            if (item.restocked_quantity > 0 or item.purchased_quantity is not None)
                            else (item.quantity if item.is_restocked else 0)
                        )
                        restock_delta = max(0, item.quantity - already_restocked)
                        if restock_delta > 0 and item.product:
                            prod = Product.objects.select_for_update().get(id=item.product.id)
                            size_col = size_map.get(item.size.upper())
                            if size_col:
                                current_qty = getattr(prod, size_col, 0)
                                setattr(prod, size_col, current_qty + restock_delta)
                                prod.save(update_fields=[size_col, 'updated_at'])

                        item.purchased_quantity = 0
                        item.restocked_quantity = item.quantity
                        item.is_restocked = True
                        item.status = OrderItemStatus.RESTOCKED
                        item.save(update_fields=['purchased_quantity', 'restocked_quantity', 'is_restocked', 'status'])

                    order.final_price = 0.00

                # If status is COMPLETED: compute final_price from effective purchased quantities
                elif new_status == OrderStatus.COMPLETED:
                    if order.items.filter(pending_exchange_status=ExchangeApprovalStatus.PENDING).exists():
                        raise ValueError("Cannot complete order while a size exchange proposal is awaiting customer approval.")
                    total_final = 0
                    for it in order.items.all():
                        if it.purchased_quantity is None and not it.is_restocked and it.status == OrderItemStatus.RESERVED:
                            it.purchased_quantity = it.quantity
                            it.restocked_quantity = 0
                            it.status = OrderItemStatus.PURCHASED
                            it.save(update_fields=['purchased_quantity', 'restocked_quantity', 'status'])
                        total_final += it.price * it.effective_purchased_quantity
                    order.final_price = total_final

                else:
                    # Active trial statuses (Pending, Accepted, Ready for Pickup) never carry a finalized bill
                    order.final_price = None

                # If transitioning to Ready for Pickup: set configurable trial reservation window
                update_fields = ['status', 'final_price', 'updated_at']

                # Priority 1: Per-order override from store owner
                custom_val = request.data.get('hold_duration_value')
                custom_unit = request.data.get('hold_duration_unit')
                hold_delta = None

                if custom_val is not None and custom_unit in (TrialDurationUnit.MINUTES, TrialDurationUnit.HOURS):
                    try:
                        v = max(1, int(custom_val))
                        hold_delta = timedelta(minutes=v) if custom_unit == TrialDurationUnit.MINUTES else timedelta(hours=v)
                    except (ValueError, TypeError):
                        hold_delta = None

                # Priority 2: Store Owner's global StoreConfiguration
                if not hold_delta:
                    store_cfg = StoreConfiguration.objects.filter(owner=request.user).first() or StoreConfiguration.objects.first()
                    if store_cfg:
                        hold_delta = store_cfg.get_duration_delta()

                # Priority 3: Fallback to settings / env variables
                if not hold_delta:
                    trial_minutes = getattr(settings, 'TRIAL_RESERVATION_MINUTES', None)
                    if trial_minutes:
                        hold_delta = timedelta(minutes=float(trial_minutes))
                    else:
                        hold_hours = getattr(settings, 'TRIAL_RESERVATION_HOURS', 24)
                        hold_delta = timedelta(hours=float(hold_hours))

                old_expires_at = order.expires_at
                deadline_updated = False
                is_extended = True
                notify_ready = bool(request.data.get('notify_ready'))

                if new_status == OrderStatus.READY:
                    # Transitioning to Ready for Pickup for the first time
                    if old_status != OrderStatus.READY or not order.ready_at:
                        order.ready_at = timezone.now()
                        order.expires_at = order.ready_at + hold_delta
                        update_fields.extend(['ready_at', 'expires_at'])
                    else:
                        # Order was ALREADY in Ready for Pickup:
                        # Preserve original ready_at! Calculate new expiration anchored from original reservation time.
                        base_time = order.ready_at
                        # Edge case: if calculated deadline from original ready_at is already in the past, anchor to now
                        if (base_time + hold_delta) <= timezone.now():
                            base_time = timezone.now()
                            order.ready_at = base_time
                            if 'ready_at' not in update_fields:
                                update_fields.append('ready_at')

                        order.expires_at = base_time + hold_delta
                        if 'expires_at' not in update_fields:
                            update_fields.append('expires_at')

                        if old_expires_at:
                            diff_sec = (order.expires_at - old_expires_at).total_seconds()
                            if abs(diff_sec) > 5:
                                deadline_updated = True
                                is_extended = diff_sec > 0
                                order.is_deadline_updated = True
                                if 'is_deadline_updated' not in update_fields:
                                    update_fields.append('is_deadline_updated')

                order.status = new_status
                order.save(update_fields=update_fields)

            # Customer notifications dispatched outside the transaction
            # Case A: Status changed to Accepted
            if old_status != OrderStatus.ACCEPTED and new_status == OrderStatus.ACCEPTED:
                try:
                    send_order_accepted_email_to_customer(order)
                except Exception as mail_err:
                    logger.error(f"Failed to send accepted email to customer for #{order.id}: {mail_err}")

            # Case B: Status changed to Ready for Try On (Exact clean logic like Accepted!) or explicit re-notify
            elif (old_status != OrderStatus.READY and new_status == OrderStatus.READY) or (new_status == OrderStatus.READY and notify_ready):
                try:
                    send_order_ready_email_to_customer(order)
                except Exception as mail_err:
                    logger.error(f"Failed to send ready email to customer for #{order.id}: {mail_err}")

            # Case C: Order was ALREADY Ready, and the store owner updated / extended the hold duration
            elif old_status == OrderStatus.READY and new_status == OrderStatus.READY and deadline_updated:
                try:
                    send_order_deadline_updated_email_to_customer(
                        order,
                        old_expires_at=old_expires_at,
                        is_extended=is_extended
                    )
                except Exception as mail_err:
                    logger.error(f"Failed to send deadline updated email to customer for #{order.id}: {mail_err}")

            out_serializer = OrderSerializer(order, context={'request': request})
            return Response(out_serializer.data, status=status.HTTP_200_OK)

        except ValueError as ve:
            return Response({'detail': str(ve)}, status=status.HTTP_400_BAD_REQUEST)
        except Exception as e:
            logger.exception("Error updating order")
            return Response({'detail': str(e)}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

    put = patch


class OrderSizeExchangeView(APIView):
    """
    POST /api/orders/<pk>/exchange-size/
    Store Owner performs a full or partial size exchange on an active order:
      - mode='instant': In-store fitting-room agreement; immediately swaps stock & splits/updates item.
      - mode='propose': Remote/pre-arrival proposal; pre-holds new size stock & asks customer for approval.
      - mode='cancel_proposal': Store owner withdraws a pending proposal & releases the pre-held stock.
    """
    permission_classes = [permissions.IsAuthenticated, IsStoreOwner]

    def post(self, request, pk):
        try:
            order = Order.objects.get(pk=pk)
        except Order.DoesNotExist:
            return Response({'detail': 'Order not found.'}, status=status.HTTP_404_NOT_FOUND)

        if order.status not in (OrderStatus.PENDING, OrderStatus.ACCEPTED, OrderStatus.READY):
            return Response(
                {'detail': 'Size exchanges can only be performed on Pending, Accepted, or Ready for Pickup requests.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        serializer = SizeExchangeInputSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        item_id = serializer.validated_data['item_id']
        mode = serializer.validated_data['mode']
        new_size = (serializer.validated_data.get('new_size') or '').upper()
        req_qty = serializer.validated_data.get('exchange_qty')

        try:
            email_payload = None
            with transaction.atomic():
                order = Order.objects.select_for_update().get(pk=pk)
                try:
                    item = order.items.select_for_update().get(id=item_id)
                except OrderItem.DoesNotExist:
                    return Response({'detail': f'Order item #{item_id} not found on Order #{pk}.'}, status=status.HTTP_404_NOT_FOUND)

                if mode == 'cancel_proposal':
                    if item.pending_exchange_status != ExchangeApprovalStatus.PENDING:
                        raise ValueError("There is no active size exchange proposal on this item.")
                    release_pending_exchange_hold(item, new_status=ExchangeApprovalStatus.NONE)
                else:
                    if not item.product:
                        raise ValueError("Cannot exchange size because this product was deleted from the catalog.")
                    if new_size == item.size.upper():
                        raise ValueError("Please pick a different size from the customer's current size.")

                    exchange_qty = item.quantity if req_qty is None else int(req_qty)
                    if exchange_qty < 1 or exchange_qty > item.quantity:
                        raise ValueError(f"Exchange quantity must be between 1 and {item.quantity}.")

                    # Clear any earlier proposal hold on this item before applying new exchange/proposal
                    if item.pending_exchange_status == ExchangeApprovalStatus.PENDING:
                        release_pending_exchange_hold(item, new_status=ExchangeApprovalStatus.NONE)

                    if mode == 'instant':
                        apply_size_exchange(order, item, new_size, exchange_qty, deduct_new_stock=True)
                    else:
                        prod = Product.objects.select_for_update().get(id=item.product.id)
                        new_col = SIZE_COL_MAP.get(new_size)
                        avail_new = getattr(prod, new_col, 0) if new_col else 0
                        if avail_new < exchange_qty:
                            raise ValueError(f"Insufficient stock for Size {new_size}. Only {avail_new} available.")
                        setattr(prod, new_col, avail_new - exchange_qty)
                        prod.save(update_fields=[new_col, 'updated_at'])

                        item.pending_exchange_size = new_size
                        item.pending_exchange_qty = exchange_qty
                        item.pending_exchange_status = ExchangeApprovalStatus.PENDING
                        item.save(update_fields=[
                            'pending_exchange_size', 'pending_exchange_qty', 'pending_exchange_status'
                        ])
                        email_payload = (item.id, new_size, exchange_qty)

            if email_payload:
                target_id, prop_size, prop_qty = email_payload
                fresh_item = order.items.filter(id=target_id).first() or item
                try:
                    send_size_exchange_proposal_email_to_customer(order, fresh_item, prop_size, prop_qty)
                except Exception as mail_err:
                    logger.error(f"Failed to email size proposal for Order #{order.id}: {mail_err}")

            order.refresh_from_db()
            out_serializer = OrderSerializer(order, context={'request': request})
            return Response(out_serializer.data, status=status.HTTP_200_OK)

        except ValueError as ve:
            return Response({'detail': str(ve)}, status=status.HTTP_400_BAD_REQUEST)
        except Exception as e:
            logger.exception("Error performing size exchange")
            return Response({'detail': str(e)}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


class CustomerExchangeResponseView(APIView):
    """
    POST /api/orders/<pk>/respond-exchange/
    Customer approves a proposed size exchange or cancels the request cleanly.
    """
    permission_classes = [permissions.IsAuthenticated]

    def post(self, request, pk):
        try:
            order = Order.objects.get(pk=pk)
        except Order.DoesNotExist:
            return Response({'detail': 'Order not found.'}, status=status.HTTP_404_NOT_FOUND)

        if order.customer_id != request.user.id:
            return Response({'detail': 'You do not have permission to respond to this order.'}, status=status.HTTP_403_FORBIDDEN)

        if order.status not in (OrderStatus.PENDING, OrderStatus.ACCEPTED, OrderStatus.READY):
            return Response({'detail': 'This request is no longer active.'}, status=status.HTTP_400_BAD_REQUEST)

        serializer = CustomerExchangeResponseSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        item_id = serializer.validated_data['item_id']
        decision = serializer.validated_data['decision']

        try:
            notify_args = None
            with transaction.atomic():
                order = Order.objects.select_for_update().get(pk=pk)
                try:
                    item = order.items.select_for_update().get(id=item_id)
                except OrderItem.DoesNotExist:
                    return Response({'detail': f'Order item #{item_id} not found.'}, status=status.HTTP_404_NOT_FOUND)

                if (
                    item.pending_exchange_status != ExchangeApprovalStatus.PENDING
                    or not item.pending_exchange_size
                    or item.pending_exchange_qty < 1
                ):
                    raise ValueError("There is no pending size exchange proposal for this item.")

                old_size = item.size
                proposed_size = item.pending_exchange_size
                exchange_qty = min(item.quantity, item.pending_exchange_qty)

                if decision == 'approve':
                    result_item = apply_size_exchange(order, item, proposed_size, exchange_qty, deduct_new_stock=False)
                    notify_args = ('approve', result_item.id, old_size, proposed_size, exchange_qty)
                else:
                    for ord_item in order.items.select_for_update():
                        release_pending_exchange_hold(ord_item, new_status=ExchangeApprovalStatus.DECLINED)
                        already_restocked = (
                            ord_item.restocked_quantity
                            if (ord_item.restocked_quantity > 0 or ord_item.purchased_quantity is not None)
                            else (ord_item.quantity if ord_item.is_restocked else 0)
                        )
                        restock_delta = max(0, ord_item.quantity - already_restocked)
                        if restock_delta > 0 and ord_item.product:
                            prod = Product.objects.select_for_update().get(id=ord_item.product.id)
                            size_col = SIZE_COL_MAP.get(ord_item.size.upper())
                            if size_col:
                                setattr(prod, size_col, getattr(prod, size_col, 0) + restock_delta)
                                prod.save(update_fields=[size_col, 'updated_at'])

                        ord_item.purchased_quantity = 0
                        ord_item.restocked_quantity = ord_item.quantity
                        ord_item.is_restocked = True
                        ord_item.status = OrderItemStatus.RESTOCKED
                        ord_item.save(update_fields=['purchased_quantity', 'restocked_quantity', 'is_restocked', 'status'])

                    order.status = OrderStatus.CANCELLED
                    order.final_price = 0.00
                    order.save(update_fields=['status', 'final_price', 'updated_at'])
                    notify_args = ('cancel_order', item.id, old_size, proposed_size, exchange_qty)

            if notify_args:
                dec, res_id, o_size, p_size, qty = notify_args
                fresh_item = order.items.filter(id=res_id).first() or item
                try:
                    send_size_exchange_response_email_to_owners(order, fresh_item, dec, o_size, p_size, qty)
                except Exception as mail_err:
                    logger.error(f"Failed to notify store owners for Order #{order.id} exchange response: {mail_err}")

            order.refresh_from_db()
            out_serializer = OrderSerializer(order, context={'request': request})
            return Response(out_serializer.data, status=status.HTTP_200_OK)

        except ValueError as ve:
            return Response({'detail': str(ve)}, status=status.HTTP_400_BAD_REQUEST)
        except Exception as e:
            logger.exception("Error responding to size exchange proposal")
            return Response({'detail': str(e)}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


# ==============================================================================
# CUSTOMER CLOUD CART VIEWS (APPROACH A: CROSS-DEVICE PERSISTENCE)
# ==============================================================================

class CartView(APIView):
    """
    Persistent Cloud Cart for Customers (Approach A):
    Allows customers to add items to their bag on one device (e.g. desktop),
    and view/manage/reserve them when logging in from any other device (e.g. mobile).
    GET: List all persistent cart items for the authenticated customer.
    POST: Add or update item quantity in customer's persistent cloud cart.
    DELETE: Remove a specific item or clear entire cart.
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        items = CustomerCartItem.objects.filter(customer=request.user).select_related('product')
        serializer = CustomerCartItemSerializer(items, many=True, context={'request': request})
        return Response(serializer.data, status=status.HTTP_200_OK)

    def post(self, request):
        serializer = AddCartItemInputSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        product_id = serializer.validated_data['resolved_product_id']
        size = serializer.validated_data['size'].upper()
        quantity = serializer.validated_data.get('quantity', 1)
        set_exact = serializer.validated_data.get('set_exact', False)

        try:
            product = Product.objects.get(id=product_id)
        except Product.DoesNotExist:
            return Response({'detail': f'Product #{product_id} not found.'}, status=status.HTTP_404_NOT_FOUND)

        size_col = f"size_{size.lower()}"
        available_stock = getattr(product, size_col, 0)

        cart_item, created = CustomerCartItem.objects.get_or_create(
            customer=request.user,
            product=product,
            size=size,
            defaults={'quantity': quantity}
        )

        if not created:
            if set_exact:
                new_qty = quantity
            else:
                new_qty = cart_item.quantity + quantity

            if available_stock and new_qty > available_stock:
                new_qty = available_stock

            if new_qty <= 0:
                cart_item.delete()
            else:
                cart_item.quantity = new_qty
                cart_item.save(update_fields=['quantity', 'updated_at'])

        items = CustomerCartItem.objects.filter(customer=request.user).select_related('product')
        out_serializer = CustomerCartItemSerializer(items, many=True, context={'request': request})
        return Response(out_serializer.data, status=status.HTTP_200_OK)

    def delete(self, request):
        clear = request.query_params.get('clear', 'false').lower() in ('true', '1')
        if clear:
            CustomerCartItem.objects.filter(customer=request.user).delete()
            return Response([], status=status.HTTP_200_OK)

        product_id = request.query_params.get('product_id') or request.query_params.get('productId')
        size = request.query_params.get('size', '').upper()

        if not product_id or not size:
            return Response({'detail': 'product_id and size are required to delete item.'}, status=status.HTTP_400_BAD_REQUEST)

        CustomerCartItem.objects.filter(
            customer=request.user,
            product_id=product_id,
            size=size
        ).delete()

        items = CustomerCartItem.objects.filter(customer=request.user).select_related('product')
        out_serializer = CustomerCartItemSerializer(items, many=True, context={'request': request})
        return Response(out_serializer.data, status=status.HTTP_200_OK)


# ==============================================================================
# STORE REVENUE & ANALYTICS VIEW
# ==============================================================================

class StoreRevenueView(APIView):
    """
    GET: Aggregate revenue, orders count, items sold, and items restocked for Store Owner.
    Supports period filters:
      - 'all': All time
      - 'this_week': Past 7 days
      - 'this_month': Current calendar month
      - 'custom': Specific month & year (e.g. ?period=custom&year=2026&month=10)
    """
    permission_classes = [permissions.IsAuthenticated, IsStoreOwner]

    def get(self, request):
        period = request.query_params.get('period', 'all').lower()
        now = timezone.now()
        local_now = timezone.localtime(now)

        completed_orders = Order.objects.filter(status=OrderStatus.COMPLETED)
        restocked_items = OrderItem.objects.filter(
            Q(is_restocked=True)
            | Q(status__in=[OrderItemStatus.RESTOCKED, OrderItemStatus.PARTIALLY_PURCHASED])
            | Q(restocked_quantity__gt=0)
        )

        if period == 'this_week':
            week_start = now - timedelta(days=7)
            completed_orders = completed_orders.filter(created_at__gte=week_start)
            restocked_items = restocked_items.filter(order__created_at__gte=week_start)
        elif period == 'this_month':
            start_of_month = local_now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
            if local_now.month == 12:
                start_of_next_month = local_now.replace(year=local_now.year + 1, month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
            else:
                start_of_next_month = local_now.replace(month=local_now.month + 1, day=1, hour=0, minute=0, second=0, microsecond=0)

            completed_orders = completed_orders.filter(created_at__gte=start_of_month, created_at__lt=start_of_next_month)
            restocked_items = restocked_items.filter(order__created_at__gte=start_of_month, order__created_at__lt=start_of_next_month)
        elif period == 'custom':
            try:
                target_year = int(request.query_params.get('year', local_now.year))
                target_month = int(request.query_params.get('month', local_now.month))
                target_month = max(1, min(12, target_month))
                start_of_target = local_now.replace(year=target_year, month=target_month, day=1, hour=0, minute=0, second=0, microsecond=0)
                if target_month == 12:
                    start_of_next_target = local_now.replace(year=target_year + 1, month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
                else:
                    start_of_next_target = local_now.replace(year=target_year, month=target_month + 1, day=1, hour=0, minute=0, second=0, microsecond=0)

                completed_orders = completed_orders.filter(created_at__gte=start_of_target, created_at__lt=start_of_next_target)
                restocked_items = restocked_items.filter(order__created_at__gte=start_of_target, order__created_at__lt=start_of_next_target)
            except (ValueError, TypeError):
                pass

        # Calculate total revenue using final_price (fallback to total_price)
        total_rev = 0
        for ord_obj in completed_orders:
            if ord_obj.final_price is not None:
                total_rev += float(ord_obj.final_price)
            else:
                total_rev += float(ord_obj.total_price)

        # Count purchased and restocked units accurately (including partial-quantity line items)
        completed_line_items = OrderItem.objects.filter(order__in=completed_orders)
        items_sold_count = sum(it.effective_purchased_quantity for it in completed_line_items)
        items_restocked_count = sum(it.effective_restocked_quantity for it in restocked_items)

        return Response({
            'period': period,
            'total_revenue': round(total_rev, 2),
            'completed_orders_count': completed_orders.count(),
            'items_sold_count': items_sold_count,
            'items_restocked_count': items_restocked_count,
        }, status=status.HTTP_200_OK)


# ==============================================================================
# STORE CONFIGURATION VIEW (DYNAMIC TRIAL HOLD POLICY)
# ==============================================================================

class StoreConfigurationView(APIView):
    """
    GET: Retrieve current store configuration & location details (public for customers and store owners).
    PUT/PATCH: Update store details, timings, and hold duration policy (Store Owner only).
    """
    def get_permissions(self):
        if self.request.method in ['PUT', 'PATCH']:
            return [permissions.IsAuthenticated(), IsStoreOwner()]
        return [permissions.AllowAny()]

    def get(self, request):
        config = None
        if request.user.is_authenticated and getattr(request.user, 'role', None) == UserRole.STORE_OWNER:
            config, _ = StoreConfiguration.objects.get_or_create(
                owner=request.user,
                defaults={
                    'trial_duration_value': int(getattr(settings, 'TRIAL_RESERVATION_MINUTES', None) or getattr(settings, 'TRIAL_RESERVATION_HOURS', 24)),
                    'trial_duration_unit': TrialDurationUnit.MINUTES if getattr(settings, 'TRIAL_RESERVATION_MINUTES', None) else TrialDurationUnit.HOURS
                }
            )
        else:
            config = StoreConfiguration.objects.first()

        if not config:
            store_owner = User.objects.filter(role=UserRole.STORE_OWNER).first()
            if store_owner:
                config, _ = StoreConfiguration.objects.get_or_create(
                    owner=store_owner,
                    defaults={
                        'trial_duration_value': int(getattr(settings, 'TRIAL_RESERVATION_MINUTES', None) or getattr(settings, 'TRIAL_RESERVATION_HOURS', 24)),
                        'trial_duration_unit': TrialDurationUnit.MINUTES if getattr(settings, 'TRIAL_RESERVATION_MINUTES', None) else TrialDurationUnit.HOURS
                    }
                )

        if config:
            serializer = StoreConfigurationSerializer(config)
            return Response(serializer.data, status=status.HTTP_200_OK)

        # Fallback default store details if database is clean
        return Response({
            'store_name': 'TryWise Fashion Studio & Trial Store',
            'address': '100 Feet Road, HAL 2nd Stage, Indiranagar, Bengaluru, Karnataka 560038',
            'landmark': 'Near Indiranagar Metro Station (Metro Pillar 84)',
            'hours': 'Monday – Sunday: 10:00 AM – 9:00 PM (Daily)',
            'phone': '+91 98765 43210',
            'email': 'support@trywise.shop',
            'trial_duration_value': 24,
            'trial_duration_unit': 'hours',
        }, status=status.HTTP_200_OK)

    def put(self, request):
        config, _ = StoreConfiguration.objects.get_or_create(
            owner=request.user,
            defaults={'trial_duration_value': 24, 'trial_duration_unit': TrialDurationUnit.HOURS}
        )
        serializer = StoreConfigurationSerializer(config, data=request.data, partial=True)
        if serializer.is_valid():
            serializer.save()
            return Response(serializer.data, status=status.HTTP_200_OK)
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)


# ==============================================================================
# SHOPPING ASSISTANT & FAQ CHATBOT VIEW (GROQ CLOUD AI + HYBRID CATALOG ENGINE)
# ==============================================================================

def parse_budget_and_query_server(text):
    """
    Local regex parser for budget ceilings, category detection, and keyword extraction.
    Used for instant local fallback if Groq is offline or API key is not configured.
    """
    raw = text.lower()
    max_price = None
    min_price = None

    def parse_amt(val_str):
        if not val_str:
            return None
        val_str = val_str.strip().lower()
        if val_str.endswith('k'):
            try:
                return float(val_str[:-1]) * 1000
            except ValueError:
                return None
        try:
            return float(val_str)
        except ValueError:
            return None

    max_match = (
        re.search(r'(?:under|below|less\s+than|within|upto|up\s+to|max|budget)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', raw, re.IGNORECASE) or
        re.search(r'<=\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', raw) or
        re.search(r'<\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', raw)
    )
    if max_match:
        max_price = parse_amt(max_match.group(1))

    min_match = (
        re.search(r'(?:above|over|more\s+than|min|at\s+least)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', raw, re.IGNORECASE) or
        re.search(r'>=\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', raw) or
        re.search(r'>\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', raw)
    )
    if min_match:
        min_price = parse_amt(min_match.group(1))

    category = 'All'
    if re.search(r'\b(men|mens|male|gentlemen|boy|boys)\b', raw) and not re.search(r'\bwomen\b', raw):
        category = 'Men'
    elif re.search(r'\b(women|womens|female|ladies|girl|girls)\b', raw):
        category = 'Women'

    clean = re.sub(r'(?:under|below|less\s+than|within|upto|up\s+to|max|budget|above|over|more\s+than|min|at\s+least)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', ' ', raw, flags=re.IGNORECASE)
    clean = re.sub(r'[<>=]\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?k?|\d+)', ' ', clean)
    clean = re.sub(r'\b(men|mens|women|womens|collection|products|product|items|item|clothes|clothing|wear|options|show|me|find|get|give|looking|for|want|need|i|the|a|an|in|of|with|please|best|cheap|affordable|any|party|wedding|formal|casual|office|festive|traditional|gym|workout|summer|winter|spring|autumn|vibe|vibes|look|looks)\b', ' ', clean, flags=re.IGNORECASE)
    clean = re.sub(r'\s+', ' ', clean).strip()

    return max_price, min_price, category, clean


class ChatAssistantView(APIView):
    """
    POST: Processes customer shopping, fashion advice, and trial inquiries.
    Restricted: Available exclusively to authenticated Customers.
    Architecture:
      1. Tier 1 (Static FAQs): Matches policy queries (Bag It, hold window, hours, address,
         payments, returns) with 0ms latency and 0 API cost.
      2. Tier 2 (Occasion / Styling / Complex Recommendations): Calls Groq Cloud AI
         (OpenAI-compatible REST endpoint via standard urllib) with catalog context and structured JSON output.
         Groq provides 14,400 free requests per day with near-instant ~200ms latency.
      3. Tier 3 (Catalog Search): Retrieves matching live Product objects from database
         and returns them formatted for interactive size selection and "+ Bag It" actions.
    """
    permission_classes = [permissions.IsAuthenticated]

    def post(self, request):
        if request.user.role != UserRole.CUSTOMER:
            return Response(
                {'detail': 'The shopping assistant is available exclusively to registered customers.'},
                status=status.HTTP_403_FORBIDDEN
            )

        message = request.data.get('message', '').strip()
        if not message:
            return Response({'detail': 'Message cannot be empty.'}, status=status.HTTP_400_BAD_REQUEST)

        # ----------------------------------------------------------------------
        # TIER 1: FAST POLICY & FAQ MATCHING (0ms latency, 0 API tokens)
        # ----------------------------------------------------------------------
        lower = message.lower()

        # Load store config for live hours, address, hold duration
        store_config = StoreConfiguration.objects.first()
        hold_val = store_config.trial_duration_value if store_config else getattr(settings, 'TRIAL_RESERVATION_HOURS', 24)
        hold_unit = store_config.trial_duration_unit if store_config else 'hours'
        hold_text = f"{hold_val} {hold_unit}"

        # 1. How Bag It Works
        if any(k in lower for k in ['how bag it works', 'how does bag it work', 'what is bag it', 'how it works', 'explain bag it', 'trial work']):
            reply = (
                "🛍️ **How Bag It Works in 4 Easy Steps:**\n\n"
                "1. **Select Your Size & Tap '+ Bag It':** Browse any item and add it to your Bag It list online. You pay **₹0 online**!\n\n"
                "2. **Store Holds Your Clothes:** Our in-store staff retrieves your reserved sizes and keeps them safely set aside in our fitting room trial area.\n\n"
                "3. **Visit The Store:** Come to our store within the trial hold window to try on your garments in private fitting rooms.\n\n"
                "4. **Pay Only For What You Love:** Take home what fits and flatters you, pay at the counter (Cash, UPI, Card), and leave the rest behind—zero hassle!"
            )
            return Response({'reply': reply, 'products': [], 'source': 'faq'}, status=status.HTTP_200_OK)

        # 2. Hold Duration / Reservation Window
        if any(k in lower for k in ['hold window', 'hold time', 'how long', 'time limit', 'duration', 'expire', 'reservation']):
            reply = (
                f"⏱️ **Trial Reservation Hold Window:**\n\n"
                f"When the store accepts your Bag It request, your items are reserved exclusively for you for **{hold_text}**.\n\n"
                f"• Your hold countdown starts immediately upon store confirmation.\n"
                f"• Please visit our store before the timer expires to try on your pieces.\n"
                f"• If the hold period passes without a visit, the items are automatically released back to public shelves."
            )
            return Response({'reply': reply, 'products': [], 'source': 'faq'}, status=status.HTTP_200_OK)

        # 3. Store Location & Hours
        if any(k in lower for k in ['location', 'address', 'where are you', 'where is the store', 'landmark', 'hours', 'timing', 'when are you open', 'phone', 'contact', 'email']):
            store_name = store_config.store_name if (store_config and store_config.store_name) else "TryWise Fashion Studio & Trial Store"
            address = store_config.address if (store_config and store_config.address) else "100 Feet Road, HAL 2nd Stage, Indiranagar, Bengaluru, Karnataka 560038"
            landmark = store_config.landmark if (store_config and store_config.landmark) else "Near Indiranagar Metro Station"
            hours = store_config.hours if (store_config and store_config.hours) else "Monday – Sunday: 10:00 AM – 9:00 PM (Daily)"
            phone = store_config.phone if (store_config and store_config.phone) else "+91 98765 43210"
            email = store_config.email if (store_config and store_config.email) else "support@trywise.shop"
            reply = (
                f"📍 **{store_name}**\n\n"
                f"• **Address:** {address}\n"
                f"• **Landmark:** {landmark}\n"
                f"• **Hours:** {hours}\n"
                f"• **Phone:** {phone}\n"
                f"• **Email:** {email}\n\n"
                f"💡 *Tip: Head over to our **About** page to see the interactive Google Map and launch 1-click GPS driving directions!*"
            )
            return Response({'reply': reply, 'products': [], 'source': 'faq'}, status=status.HTTP_200_OK)

        # 4. Payment
        if any(k in lower for k in ['payment', 'how to pay', 'online payment', 'pay online', 'free', 'cost online', 'cash', 'upi', 'card']):
            reply = (
                "💳 **Zero-Risk In-Store Payment:**\n\n"
                "• **Online Cost:** **₹0.00**. TryWise never asks for credit card numbers, CVVs, or UPI payments online.\n"
                "• **In-Store Payment:** After you've tried on your reserved garments and decided what looks best on you, simply proceed to checkout.\n"
                "• We accept **Cash, UPI (Google Pay, PhonePe, Paytm), and all Credit/Debit cards** in-store."
            )
            return Response({'reply': reply, 'products': [], 'source': 'faq'}, status=status.HTTP_200_OK)

        # 5. Returns & Exchanges
        if any(k in lower for k in ['return', 'exchange', 'refund', 'policy', 'fit issue']):
            reply = (
                "🔄 **Try-Before-You-Buy & Exchanges:**\n\n"
                "Because you try on every piece in our store fitting rooms before buying, size and fit disappointments are virtually eliminated!\n\n"
                "• If you ever need an exchange after purchasing, bring the unworn product with intact tags and store receipt within **7 days**."
            )
            return Response({'reply': reply, 'products': [], 'source': 'faq'}, status=status.HTTP_200_OK)

        # ----------------------------------------------------------------------
        # TIER 2: GROQ CLOUD AI REASONING (Llama 3.3 / 3.1 Occasion & Styling)
        # ----------------------------------------------------------------------
        groq_api_key = getattr(settings, 'GROQ_API_KEY', '').strip()
        groq_model = getattr(settings, 'GROQ_MODEL', 'llama-3.3-70b-versatile').strip()

        ai_reply = None
        filter_category = "All"
        filter_search = ""
        filter_max_price = None

        if groq_api_key:
            try:
                system_instruction = (
                    "You are TryWise Shopping Assistant, a chic, friendly, and helpful AI fashion advisor for TryWise.\n"
                    "About TryWise: Customers browse clothing online, select their size, and tap '+ Bag It' to hold items for an in-store trial for free (₹0 online payment). "
                    "They try them in physical fitting rooms and only pay for what they like at the counter.\n"
                    "Categories: Men, Women.\n"
                    "Inventory includes linen shirts, casual & formal shirts, denim jackets, cotton trousers, floral dresses, etc.\n\n"
                    "Instructions:\n"
                    "1. Respond conversationally with friendly, practical styling advice, occasion suggestions, or answers (2-3 sentences max).\n"
                    "2. Extract or infer clothing search filters to help us display matching products from our catalog.\n"
                    "3. Respond ONLY in a JSON object with this exact structure:\n"
                    "{\n"
                    "  \"reply\": \"Your conversational advice here...\",\n"
                    "  \"filters\": {\n"
                    "    \"category\": \"Men\" | \"Women\" | \"All\",\n"
                    "    \"search\": \"keyword like linen, shirt, dress, jacket (or empty string)\",\n"
                    "    \"max_price\": number or null\n"
                    "  }\n"
                    "}\n"
                    "4. IMPORTANT: Do NOT put occasion/lifestyle words (such as 'party', 'wedding', 'formal', 'casual', 'office', 'festive', 'traditional', 'summer', 'winter') in the 'search' filter. "
                    "The 'search' filter matches directly against product names. For occasion or lifestyle requests, set 'category' ('Men' or 'Women') and set 'search' to an empty string '' (or a specific garment type if mentioned, like 'shirt', 'blazer', 'trousers', 'dress'), so that the customer can browse the full matching collection in the catalog without 0-result errors."
                )

                payload = {
                    "model": groq_model,
                    "messages": [
                        {"role": "system", "content": system_instruction},
                        {"role": "user", "content": message}
                    ],
                    "response_format": {"type": "json_object"},
                    "max_tokens": 1200
                }

                url = "https://api.groq.com/openai/v1/chat/completions"
                req = urllib.request.Request(
                    url,
                    data=json.dumps(payload).encode('utf-8'),
                    headers={
                        'Content-Type': 'application/json',
                        'Authorization': f'Bearer {groq_api_key}',
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
                    },
                    method='POST'
                )

                with urllib.request.urlopen(req, timeout=8) as response:
                    res_body = response.read().decode('utf-8')
                    res_json = json.loads(res_body)
                    choices = res_json.get('choices', [])
                    if choices:
                        content_text = choices[0].get('message', {}).get('content', '')
                        parsed = json.loads(content_text)
                        ai_reply = parsed.get('reply')
                        filters = parsed.get('filters', {})
                        raw_cat = str(filters.get('category', 'All')).strip()
                        if raw_cat.lower() in ['men', 'man', 'male', 'boy']:
                            filter_category = 'Men'
                        elif raw_cat.lower() in ['women', 'woman', 'female', 'ladies', 'girl']:
                            filter_category = 'Women'
                        else:
                            filter_category = 'All'

                        filter_search = str(filters.get('search', '')).strip()
                        filter_max_price = filters.get('max_price')
            except Exception as e:
                logger.warning("Groq Cloud AI call failed or timed out: %s. Falling back to local catalog parser.", e)

        # ----------------------------------------------------------------------
        # TIER 3: CATALOG SEARCH & PRODUCT RETRIEVAL
        # ----------------------------------------------------------------------
        # If Groq didn't supply filters, use local regex parser as reliable fallback
        if not ai_reply:
            parsed_budget, parsed_min, parsed_cat, parsed_kw = parse_budget_and_query_server(message)
            filter_category = parsed_cat
            filter_search = parsed_kw
            filter_max_price = parsed_budget

        # Query database for matching products
        products = Product.objects.all()

        if filter_category and filter_category.lower() != 'all':
            products = products.annotate(cat_lower=Lower('category')).filter(cat_lower=filter_category.lower())

        if filter_max_price:
            try:
                products = products.filter(price__lte=float(filter_max_price))
            except (ValueError, TypeError):
                pass

        if filter_search:
            keywords = [w.strip() for w in filter_search.lower().split() if w.strip()]
            products = products.annotate(name_lower=Lower('name'), cat_search_lower=Lower('category'))
            for kw in keywords:
                products = products.filter(Q(name_lower__contains=kw) | Q(cat_search_lower__contains=kw))

        # If keyword was too restrictive and returned 0 products, broaden to category / budget
        if not products.exists() and (filter_max_price or filter_category != 'All'):
            broadened = Product.objects.all()
            if filter_category and filter_category.lower() != 'all':
                broadened = broadened.annotate(cat_lower=Lower('category')).filter(cat_lower=filter_category.lower())
            if filter_max_price:
                try:
                    broadened = broadened.filter(price__lte=float(filter_max_price))
                except (ValueError, TypeError):
                    pass
            if broadened.exists():
                products = broadened
                # When keyword returned 0 literal title matches and we broadened,
                # clear filter_search so frontend doesn't lock the search bar to a keyword with 0 matches
                filter_search = ''
        elif not products.exists() and filter_search:
            # If search keyword (e.g. occasion term like "party") yielded 0 products across catalog,
            # fall back to all available products and clear filter_search
            products = Product.objects.all()
            filter_search = ''

        total_matches = products.count()
        serialized_products = ProductSerializer(products[:3], many=True, context={'request': request}).data

        if not ai_reply:
            if serialized_products:
                cat_desc = f" in {filter_category}" if filter_category != 'All' else ""
                price_desc = f" under ₹{int(filter_max_price):,}" if filter_max_price else ""
                kw_desc = f" for '{filter_search}'" if filter_search else ""
                showing_text = (
                    f"top **{len(serialized_products)}** of {total_matches} picks"
                    if total_matches > len(serialized_products)
                    else f"**{len(serialized_products)}** recommended item{'s' if len(serialized_products) != 1 else ''}"
                )
                ai_reply = (
                    f"✨ Here are the {showing_text}{cat_desc}{kw_desc}{price_desc}! "
                    f"Pick your size and tap **+ Bag It** to reserve for your in-store trial:"
                )
            else:
                ai_reply = (
                    f"I couldn't find items matching your exact request. Try searching for other keywords (like *'linen'*, *'shirt'*, or *'dress'*) or raising your budget ceiling."
                )

        return Response({
            'reply': ai_reply,
            'products': serialized_products,
            'total_count': total_matches,
            'filters': {
                'category': filter_category,
                'search': filter_search,
                'max_price': filter_max_price
            },
            'source': 'groq' if (groq_api_key and ai_reply) else 'catalog'
        }, status=status.HTTP_200_OK)


