import React, { useState, useEffect, useRef } from "react";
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
  const [page, setPageState] = useState("home");
  const [category, setCategory] = useState("All");
  const [searchQuery, setSearchQuery] = useState("");
  const [cart, setCart] = useState([]);
  const [profileOpen, setProfileOpen] = useState(false);
  const [pendingRequestsCount, setPendingRequestsCount] = useState(0);
  const [postLoginIntent, setPostLoginIntent] = useState(null);
  const [productsReturnOrigin, setProductsReturnOrigin] = useState(null);
  const [cartPreferredTab, setCartPreferredTab] = useState(null);
  const [featuredProductId, setFeaturedProductId] = useState(null);
  const isPopStateRef = useRef(false);

  const navigateTo = (nextPage, opts = {}) => {
    const nextCat = opts.category !== undefined ? opts.category : category;
    const nextSearch = opts.searchQuery !== undefined ? opts.searchQuery : searchQuery;
    const nextReturnOrigin = opts.returnOrigin !== undefined ? opts.returnOrigin : null;
    const nextFeaturedId = opts.featuredProductId !== undefined ? opts.featuredProductId : null;

    if (opts.category !== undefined) setCategory(nextCat);
    if (opts.searchQuery !== undefined) setSearchQuery(nextSearch);
    setProductsReturnOrigin(nextReturnOrigin);
    setFeaturedProductId(nextFeaturedId);

    if (opts.cartTab) {
      setCartPreferredTab({
        tab: opts.cartTab,
        filter: opts.cartFilter || "all",
        nonce: Date.now(),
      });
    } else if (nextPage !== "cart") {
      setCartPreferredTab(null);
    }

    setPageState(nextPage);

    if (!isPopStateRef.current) {
      const historyState = {
        page: nextPage,
        category: nextCat,
        searchQuery: nextSearch,
        returnOrigin: nextReturnOrigin,
        featuredProductId: nextFeaturedId,
        cartTab: opts.cartTab || null,
        cartFilter: opts.cartFilter || null,
      };
      try {
        if (opts.replace) {
          window.history.replaceState(historyState, "");
        } else {
          window.history.pushState(historyState, "");
        }
      } catch (err) {
        // Ignore history API errors in restricted contexts
      }
    }
  };

  const setPage = (nextPage, opts = {}) => {
    navigateTo(nextPage, { ...opts, returnOrigin: null });
  };

  // Sync SPA page navigation with browser Back / Forward buttons (popstate)
  useEffect(() => {
    try {
      window.history.replaceState(
        {
          page: "home",
          category: "All",
          searchQuery: "",
          returnOrigin: null,
          cartTab: null,
          cartFilter: null,
        },
        ""
      );
    } catch (err) {
      // Ignore history API errors
    }

    const handlePopState = (event) => {
      const st = event.state;
      if (!st || !st.page) return;
      isPopStateRef.current = true;
      if (st.category !== undefined) setCategory(st.category);
      if (st.searchQuery !== undefined) setSearchQuery(st.searchQuery);
      setProductsReturnOrigin(st.returnOrigin || null);
      setFeaturedProductId(st.featuredProductId || null);
      if (st.cartTab) {
        setCartPreferredTab({
          tab: st.cartTab,
          filter: st.cartFilter || "all",
          nonce: Date.now(),
        });
      } else {
        setCartPreferredTab(null);
      }
      setPageState(st.page);
      window.scrollTo({ top: 0, behavior: "smooth" });
      setTimeout(() => {
        isPopStateRef.current = false;
      }, 0);
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  // Execute intent-based redirection after user logs in or registers
  useEffect(() => {
    if (user && postLoginIntent) {
      if (postLoginIntent.page === "products") {
        const cat = postLoginIntent.category || "All";
        navigateTo("products", {
          category: cat,
          searchQuery: postLoginIntent.search || "",
          returnOrigin: null,
        });
      } else if (postLoginIntent.page === "cart") {
        navigateTo("cart");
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

  const goProducts = (targetCategory = "All", initialSearch = "", returnOrigin = null, extraOpts = {}) => {
    const cat =
      typeof targetCategory === "string" &&
      (targetCategory === "Women" || targetCategory === "Men")
        ? targetCategory
        : "All";

    if (!user) {
      setPostLoginIntent({
        page: "products",
        category: cat,
        search: initialSearch,
        featuredProductId: extraOpts?.featuredProductId || null,
      });
      setLoginModal("login");
      return;
    }

    // Preserve the originating tab/filter on the current history entry so browser Back restores it
    if (returnOrigin?.page === "cart") {
      try {
        window.history.replaceState(
          {
            ...(window.history.state || {}),
            page: "cart",
            cartTab: returnOrigin.tab || "orders",
            cartFilter: returnOrigin.filter || "all",
          },
          ""
        );
      } catch (err) {
        // Ignore history API errors
      }
    }

    navigateTo("products", {
      category: cat,
      searchQuery: initialSearch || "",
      returnOrigin: returnOrigin || null,
      featuredProductId: extraOpts?.featuredProductId || null,
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleBackFromProducts = () => {
    if (!productsReturnOrigin) {
      setPage("home");
      return;
    }
    const target = productsReturnOrigin;
    navigateTo(target.page || "cart", {
      cartTab: target.tab || "orders",
      cartFilter: target.filter || "all",
      returnOrigin: null,
    });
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
          returnOrigin={productsReturnOrigin}
          onBack={handleBackFromProducts}
          featuredProductId={featuredProductId}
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
          preferredTab={cartPreferredTab}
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