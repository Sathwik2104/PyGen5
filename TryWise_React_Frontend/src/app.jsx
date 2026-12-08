import React, { useState, useEffect } from "react";
import { AuthProvider, useAuth } from "./context/AuthContext.jsx";
import { ToastProvider } from "./context/ToastContext.jsx";
import Header from "./components/Header.jsx";
import Footer from "./components/Footer.jsx";
import LoginModal from "./components/LoginModal.jsx";
import AddProductModal from "./components/AddProductModal.jsx";
import Chatbot from "./components/Chatbot.jsx";
import Home from "./pages/Home.jsx";
import Products from "./pages/Products.jsx";
import Cart from "./pages/Cart.jsx";
import StoreRequests from "./pages/StoreRequests.jsx";
import Info from "./pages/Info.jsx";
import { fetchOrders, fetchCart, addToCloudCart, removeFromCloudCart } from "./services/api.js";
import "./style.css";

function MainContent() {
  const { user, tokens } = useAuth();
  const [loginModal, setLoginModal] = useState(null); // 'login' | 'register'
  const [addProductModal, setAddProductModal] = useState(false);
  const [page, setPage] = useState("home");
  const [category, setCategory] = useState("All");
  const [searchQuery, setSearchQuery] = useState("");
  const [cart, setCart] = useState([]);
  const [profileOpen, setProfileOpen] = useState(false);
  const [pendingRequestsCount, setPendingRequestsCount] = useState(0);
  const [postLoginIntent, setPostLoginIntent] = useState(null);

  // Execute intent-based redirection after user logs in or registers
  useEffect(() => {
    if (user && postLoginIntent) {
      if (postLoginIntent.page === "products") {
        const cat = postLoginIntent.category || "All";
        setCategory(cat);
        setSearchQuery(postLoginIntent.search || "");
        setPage("products");
      } else if (postLoginIntent.page === "cart") {
        setPage("cart");
      }
      window.scrollTo({ top: 0, behavior: "smooth" });
      setPostLoginIntent(null);
    }
  }, [user, postLoginIntent]);

  // For store owners, poll/fetch pending orders count for the notification badge
  useEffect(() => {
    let interval;
    if (user?.role === "store_owner" && tokens?.access) {
      const checkRequests = async () => {
        try {
          const orders = await fetchOrders(tokens.access);
          const pending = orders.filter((o) => o.status === "Pending").length;
          setPendingRequestsCount(pending);
        } catch (err) {
          // silently handle background count fetch
        }
      };
      checkRequests();
      interval = setInterval(checkRequests, 20000); // refresh every 20 seconds
    } else {
      setPendingRequestsCount(0);
    }
    return () => clearInterval(interval);
  }, [user, tokens]);

  // Approach A: Cross-device persistent Bag It cart sync for customers
  useEffect(() => {
    if (user?.role === "customer" && tokens?.access) {
      fetchCart(tokens.access)
        .then((cloudCart) => {
          if (cloudCart && Array.isArray(cloudCart) && cloudCart.length > 0) {
            setCart(cloudCart);
          }
        })
        .catch((err) => console.warn("Failed to sync cloud cart across devices:", err));
    } else if (!user) {
      setCart([]);
    }
  }, [user, tokens]);

  const goProducts = (targetCategory = "All", initialSearch = "") => {
    const cat =
      typeof targetCategory === "string" &&
      (targetCategory === "Women" || targetCategory === "Men")
        ? targetCategory
        : "All";

    if (!user) {
      setPostLoginIntent({ page: "products", category: cat, search: initialSearch });
      setLoginModal("login");
      return;
    }

    setCategory(cat);
    setSearchQuery(initialSearch || "");
    setPage("products");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Unified cart quantity adjuster (supports +1 / -1 per productId + size with stock check & cloud sync)
  const updateCartQty = (item, delta = 1) => {
    if (!user) {
      setLoginModal("login");
      return { ok: false, qty: 0, reason: "auth" };
    }

    const existing = cart.find(
      (ci) => ci.productId === item.productId && ci.size === item.size
    );
    const currentQty = existing ? existing.quantity : 0;
    const nextQty = currentQty + delta;

    if (delta > 0 && item.availableStock && nextQty > item.availableStock) {
      return { ok: false, qty: currentQty, reason: "stock" };
    }

    if (nextQty <= 0) {
      setCart((prevCart) =>
        prevCart.filter(
          (ci) => !(ci.productId === item.productId && ci.size === item.size)
        )
      );
      if (tokens?.access) {
        removeFromCloudCart(item.productId, item.size, tokens.access).catch((err) =>
          console.warn("Failed to remove item from cloud cart:", err)
        );
      }
      return { ok: true, qty: 0 };
    }

    setCart((prevCart) => {
      const idx = prevCart.findIndex(
        (ci) => ci.productId === item.productId && ci.size === item.size
      );
      if (idx > -1) {
        const nextCart = [...prevCart];
        nextCart[idx] = { ...nextCart[idx], quantity: nextQty };
        return nextCart;
      }
      return [...prevCart, { ...item, quantity: nextQty }];
    });

    if (tokens?.access) {
      addToCloudCart(
        { productId: item.productId, size: item.size, quantity: delta },
        tokens.access
      ).catch((err) => console.warn("Failed to sync item to cloud cart:", err));
    }

    return { ok: true, qty: nextQty };
  };

  // Add item to cart with selected size (+1)
  const addToCart = (item) => {
    const res = updateCartQty(item, 1);
    if (!res.ok && res.reason === "stock") {
      alert(`Only ${item.availableStock} available in stock for Size ${item.size}.`);
    }
    return res;
  };

  return (
    <>
      <Header
        setPage={setPage}
        goProducts={goProducts}
        cartCount={cart.reduce((sum, i) => sum + i.quantity, 0)}
        profileOpen={profileOpen}
        setProfileOpen={setProfileOpen}
        setLoginModal={setLoginModal}
        onOpenAddProduct={() => setAddProductModal(true)}
        requestsCount={pendingRequestsCount}
      />

      {page === "home" && (
        <Home
          go={goProducts}
          user={user}
          setPage={setPage}
          setCategory={setCategory}
          setLoginModal={setLoginModal}
          pendingRequestsCount={pendingRequestsCount}
          onOpenAddProduct={() => setAddProductModal(true)}
        />
      )}

      {page === "products" && (
        <Products
          category={category}
          setCategory={setCategory}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          cart={cart}
          addToCart={addToCart}
          updateCartQty={updateCartQty}
          onOpenAddProduct={() => setAddProductModal(true)}
          onOpenLogin={setLoginModal}
        />
      )}

      {page === "cart" && (
        <Cart
          cart={cart}
          setCart={setCart}
          addToCart={addToCart}
          updateCartQty={updateCartQty}
          setPage={setPage}
          goProducts={goProducts}
          onOpenLogin={setLoginModal}
        />
      )}

      {page === "store-requests" && <StoreRequests onOpenLogin={setLoginModal} />}

      {page === "about" && (
        <Info
          title="About TryWise"
          text="TryWise bridges digital browsing and physical shopping. Discover collections, Bag It, then visit the store to try and confidently choose what you love."
          goProducts={goProducts}
          setPage={setPage}
        />
      )}

      {/* INTELLIGENT SHOPPING ASSISTANT & FAQ CHATBOT (Only for logged-in Customers) */}
      {user && user.role === "customer" && (
        <Chatbot
          addToCart={addToCart}
          goProducts={goProducts}
          onOpenLogin={setLoginModal}
        />
      )}

      {/* LOGIN / AUTH MODAL */}
      {loginModal && (
        <LoginModal
          type={loginModal}
          close={() => setLoginModal(null)}
          setLoginModal={setLoginModal}
        />
      )}

      {/* STORE OWNER: ADD PRODUCT MODAL */}
      {addProductModal && (
        <AddProductModal
          close={() => setAddProductModal(false)}
          onProductAdded={() => {
            // Trigger products refresh by changing category or reload
            setCategory((c) => (c === "All" ? "All " : "All"));
            setPage("products");
          }}
        />
      )}

      <Footer />
    </>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <ToastProvider>
        <MainContent />
      </ToastProvider>
    </AuthProvider>
  );
}