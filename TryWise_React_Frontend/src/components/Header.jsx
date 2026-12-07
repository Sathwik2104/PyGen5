import React, { useState, useEffect, useRef } from "react";
import { useAuth } from "../context/AuthContext.jsx";

export default function Header({
  setPage,
  goProducts,
  cartCount,
  profileOpen,
  setProfileOpen,
  setLoginModal,
  onOpenAddProduct,
  requestsCount = 0,
}) {
  const { user, logout } = useAuth();
  const isStoreOwner = user?.role === "store_owner";

  // Trigger attention animation on Bag It button whenever items are added
  const [bagPulse, setBagPulse] = useState(false);
  const prevCartCountRef = useRef(cartCount);

  useEffect(() => {
    if (!user || isStoreOwner) {
      prevCartCountRef.current = 0;
      setBagPulse(false);
      return;
    }

    if (cartCount > prevCartCountRef.current) {
      setBagPulse(false);
      const raf = requestAnimationFrame(() => setBagPulse(true));
      const timer = setTimeout(() => setBagPulse(false), 800);
      prevCartCountRef.current = cartCount;
      return () => {
        cancelAnimationFrame(raf);
        clearTimeout(timer);
      };
    }

    prevCartCountRef.current = cartCount;
  }, [cartCount, user, isStoreOwner]);

  const handleLogout = () => {
    logout();
    setProfileOpen(false);
    setPage("home");
  };

  return (
    <header>
      {/* LOGO */}
      <button className="logo-btn" onClick={() => setPage("home")} title="TryWise Home">
        <img src="/trywise-logo.png" alt="TryWise Shop Smart" className="header-logo-img" />
      </button>

      {/* NAVIGATION LINKS */}
      <nav>
        <button onClick={() => setPage("home")}>Home</button>
        <button onClick={() => goProducts("All")}>Products</button>
        {isStoreOwner && (
          <button onClick={() => setPage("store-requests")}>
            Bag Requests {requestsCount > 0 && <span className="req-bubble">{requestsCount}</span>}
          </button>
        )}
        <button
          onClick={() => {
            setPage("home");
            setTimeout(() => {
              document.getElementById("how")?.scrollIntoView({ behavior: "smooth" });
            }, 100);
          }}
        >
          How It Works
        </button>
        <button onClick={() => setPage("about")}>About</button>
      </nav>

      {/* RIGHT SIDE ACTIONS */}
      <div className="actions">
        {/* STORE OWNER: ADD PRODUCT & REQUESTS QUICK ACTION */}
        {isStoreOwner && (
          <>
            <button
              className="pill pill-primary"
              onClick={onOpenAddProduct}
            >
              + Add Product
            </button>
            <button
              className="pill"
              onClick={() => setPage("store-requests")}
            >
              Requests <i>{requestsCount}</i>
            </button>
          </>
        )}

        {/* CUSTOMER: BAG IT BADGE WITH ATTENTION PULSE ANIMATION */}
        {!isStoreOwner && user && (
          <button
            className={`pill pill-bag ${bagPulse ? "bag-pulse-active" : ""}`}
            onClick={() => setPage("cart")}
            title="View your Bag It & Trial Requests"
          >
            Bag It <i>{cartCount}</i>
          </button>
        )}

        {/* PROFILE TOGGLE (LOGGED IN) OR DIRECT SIGN IN / SIGN UP (GUEST) */}
        {user ? (
          <>
            <button
              className="profile"
              onClick={() => setProfileOpen(!profileOpen)}
              aria-expanded={profileOpen}
              title="Account Profile"
            >
              <span>{user.first_name || user.username}</span>
              <span className={`profile-caret ${profileOpen ? "open" : ""}`}>
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </span>
            </button>

            {/* PROFILE DROPDOWN */}
            {profileOpen && (
              <div className="menu">
                <strong>
                  {user.first_name ? `${user.first_name} ${user.last_name || ""}` : user.username}
                </strong>
                <small>{isStoreOwner ? "Store Owner" : "Customer"}</small>

                {isStoreOwner ? (
                  <>
                    <button
                      onClick={() => {
                        setPage("store-requests");
                        setProfileOpen(false);
                      }}
                    >
                      Customer Requests ({requestsCount})
                    </button>
                    <button
                      onClick={() => {
                        goProducts("All");
                        setProfileOpen(false);
                      }}
                    >
                      Manage Products
                    </button>
                    <button
                      onClick={() => {
                        onOpenAddProduct();
                        setProfileOpen(false);
                      }}
                    >
                      + Add New Product
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() => {
                      setPage("cart");
                      setProfileOpen(false);
                    }}
                  >
                    My Bag & Requests
                  </button>
                )}

                <button onClick={handleLogout}>Logout</button>
              </div>
            )}
          </>
        ) : (
          <div className="header-auth-btns">
            <button
              type="button"
              className="pill header-signin-btn"
              onClick={() => {
                setProfileOpen(false);
                setLoginModal("login");
              }}
            >
              Sign In
            </button>
            <button
              type="button"
              className="pill pill-primary header-signup-btn"
              onClick={() => {
                setProfileOpen(false);
                setLoginModal("register");
              }}
            >
              Sign Up
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
