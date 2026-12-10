import React, { useState, useEffect } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { createOrder, fetchOrders, addToCloudCart, removeFromCloudCart, clearCloudCart, respondToSizeExchange } from "../services/api.js";
import ImageModal from "../components/ImageModal.jsx";

/**
 * Cart ("Bag It") Page Component:
 * - Customers review selected clothing items before store visit.
 * - View image thumbnails (clickable for high-res zoom).
 * - Edit quantities with [+] and [-] (capped by in-stock limits).
 * - Remove unwanted items.
 * - Submit the Bag It request to the Django backend (atomically reserves stock).
 */
/**
 * Formats hold duration dynamically (e.g. "2-minute", "30-minute", "24-hour")
 */
const getTrialTimeframeLabel = (ord) => {
  if (ord?.expires_at) {
    const start = ord.ready_at ? new Date(ord.ready_at).getTime() : new Date(ord.created_at).getTime();
    const end = new Date(ord.expires_at).getTime();
    const diffSec = Math.max(0, Math.round((end - start) / 1000));
    if (diffSec < 3600) {
      const mins = Math.max(1, Math.round(diffSec / 60));
      return `${mins}-minute`;
    } else {
      const hrs = Math.max(1, Math.round(diffSec / 3600));
      return `${hrs}-hour`;
    }
  }
  return "trial";
};

export default function Cart({ cart, setCart, addToCart, updateCartQty, setPage, goProducts, onOpenLogin, preferredTab }) {
  const { user, tokens } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [successOrder, setSuccessOrder] = useState(null);
  const [previewImage, setPreviewImage] = useState(null);
  const [customerOrders, setCustomerOrders] = useState([]);
  const [respondingItemId, setRespondingItemId] = useState(null);
  const [activeTab, setActiveTab] = useState(
    preferredTab?.tab ? preferredTab.tab : cart.length > 0 ? "bag" : "orders"
  );
  const [orderFilter, setOrderFilter] = useState(preferredTab?.filter || "all");

  useEffect(() => {
    if (preferredTab?.tab) {
      setActiveTab(preferredTab.tab);
    }
    if (preferredTab?.filter) {
      setOrderFilter(preferredTab.filter);
    }
  }, [preferredTab]);

  useEffect(() => {
    if (user && tokens?.access) {
      fetchOrders(tokens.access)
        .then((data) => {
          setCustomerOrders(data);
          if (!preferredTab?.tab && cart.length === 0 && data && data.length > 0) {
            setActiveTab("orders");
          }
        })
        .catch((err) => console.error("Error loading orders:", err));
    }
  }, [user, tokens, successOrder]);

  // Update quantity of an item
  const handleQuantityChange = (index, delta) => {
    setCart((prevCart) => {
      const nextCart = [...prevCart];
      const item = nextCart[index];
      const newQty = item.quantity + delta;

      if (newQty <= 0) {
        // Sync remove to cloud cart
        if (tokens?.access) {
          removeFromCloudCart(item.productId, item.size, tokens.access).catch(console.warn);
        }
        return nextCart.filter((_, i) => i !== index);
      }

      // Cap at available stock
      if (item.availableStock && newQty > item.availableStock) {
        alert(`Only ${item.availableStock} available in stock for Size ${item.size}.`);
        return prevCart;
      }

      // Sync updated quantity to cloud cart (Approach A: Cross-device persistence)
      if (tokens?.access) {
        addToCloudCart({ productId: item.productId, size: item.size, quantity: delta }, tokens.access).catch(console.warn);
      }

      nextCart[index] = { ...item, quantity: newQty };
      return nextCart;
    });
  };

  // Remove single item
  const handleRemoveItem = (index) => {
    const item = cart[index];
    if (item && tokens?.access) {
      removeFromCloudCart(item.productId, item.size, tokens.access).catch(console.warn);
    }
    setCart((prev) => prev.filter((_, i) => i !== index));
  };

  // Clear entire bag (local + cloud)
  const handleClearBag = () => {
    if (!cart.length) return;
    if (!window.confirm("Remove all items from your Bag It?")) return;
    setCart([]);
    if (tokens?.access) {
      clearCloudCart(tokens.access).catch(console.warn);
    }
    showToast("Your Bag It has been cleared.", "info");
  };

  // Re-add item from a past trial request back into Active Bag
  const handleBagAgain = (it) => {
    if (!it.product) {
      showToast("This piece is no longer in the store catalog.", "error");
      return;
    }

    const stock = Number(it.available_stock ?? 0);
    if (stock <= 0) {
      showToast(`Size ${it.size} is currently out of stock. Tap 'View Product' to check other sizes.`, "error");
      return;
    }

    const payload = {
      productId: it.product,
      name: it.product_name || "Piece",
      category: it.product_category || "All",
      price: Number(it.current_price ?? it.price ?? 0),
      image: it.product_image || null,
      size: it.size,
      availableStock: stock,
    };

    const res = updateCartQty
      ? updateCartQty(payload, 1)
      : addToCart
      ? addToCart(payload)
      : { ok: false };

    if (!res || !res.ok) {
      if (res?.reason === "stock") {
        showToast(`Only ${stock} available in stock for Size ${it.size}.`, "error");
      }
      return;
    }

    showToast(`Added ${payload.name} (Size ${it.size}) back to your Bag It!`, "success");
  };

  // Customer responds to a store owner's size exchange proposal ('approve' | 'cancel_order')
  const handleExchangeResponse = async (orderId, item, decision) => {
    if (decision === "cancel_order") {
      if (
        !window.confirm(
          `Declining Size ${item.pending_exchange_size} will cancel Request #${orderId} and return all reserved items back to the store. Continue?`
        )
      ) {
        return;
      }
    }
    try {
      setRespondingItemId(item.id);
      const updated = await respondToSizeExchange(
        orderId,
        { item_id: item.id, decision },
        tokens?.access
      );
      setCustomerOrders((prev) => prev.map((o) => (o.id === orderId ? updated : o)));
      if (decision === "approve") {
        showToast(`Confirmed Size ${item.pending_exchange_size} on Request #${orderId}!`, "success");
      } else {
        showToast(`Request #${orderId} cancelled and reserved stock released.`, "info");
      }
    } catch (err) {
      showToast(err.message || "Could not submit your response.", "error");
    } finally {
      setRespondingItemId(null);
    }
  };

  // Submit Bag It request to Django backend
  const handleSubmitOrder = async () => {
    if (!cart.length) return;

    setLoading(true);
    setError(null);

    try {
      const payload = {
        items: cart.map((item) => ({
          product_id: item.productId,
          size: item.size,
          quantity: item.quantity,
        })),
      };

      const res = await createOrder(payload, tokens?.access);
      setSuccessOrder(res.order);
      setCart([]); // Clear cart upon successful request
      setActiveTab("orders"); // Switch to orders tab so customer immediately sees their submitted request
      if (tokens?.access) {
        fetchOrders(tokens.access).then(setCustomerOrders).catch(console.warn);
      }
    } catch (err) {
      setError(err.message || "Failed to submit Bag It request.");
    } finally {
      setLoading(false);
    }
  };

  const totalPrice = cart.reduce(
    (sum, item) => sum + (Number(item.price) || 0) * (item.quantity || 1),
    0
  );

  if (!user) {
    return (
      <main className="page" style={{ maxWidth: "600px", margin: "60px auto", textAlign: "center" }}>
        <div className="empty" style={{ padding: "50px 30px" }}>
          <div style={{ fontSize: "2.8rem", marginBottom: "12px" }}>🛍</div>
          <label>YOUR BAG</label>
          <h2 style={{ fontSize: "28px", margin: "12px 0 8px" }}>Sign In to View Bag It</h2>
          <p style={{ color: "var(--muted)", marginBottom: "24px" }}>
            Log in to manage your in-store selection, adjust sizes, and send requests.
          </p>
          <button
            className="primary"
            onClick={() => onOpenLogin && onOpenLogin("login")}
            style={{ padding: "12px 28px", borderRadius: "25px" }}
          >
            Sign In ↗
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="page" style={{ maxWidth: "880px", margin: "0 auto", padding: "40px 6vw" }}>
      <label>YOUR IN-STORE SELECTION</label>

      <h1 style={{ margin: "4px 0 14px 0" }}>
        My <em>Bag It.</em>
      </h1>

      <p style={{ color: "var(--muted)", marginBottom: "28px" }}>
        Review your clothing sizes and quantities. Once submitted, the store owner prepares your items for trial.
      </p>

      {/* TABS: ACTIVE BAG vs MY TRIAL REQUESTS */}
      <div
        style={{
          display: "inline-flex",
          background: "var(--paper)",
          border: "1px solid var(--line)",
          borderRadius: "30px",
          padding: "4px",
          marginBottom: "28px",
          gap: "4px",
        }}
      >
        <button
          type="button"
          onClick={() => setActiveTab("bag")}
          style={{
            padding: "9px 20px",
            borderRadius: "24px",
            border: "none",
            fontSize: "14px",
            fontWeight: "600",
            cursor: "pointer",
            transition: "all 0.2s ease",
            background: activeTab === "bag" ? "var(--ink)" : "transparent",
            color: activeTab === "bag" ? "var(--white)" : "var(--muted)",
          }}
        >
          🛍️ Active Bag ({cart.length})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("orders")}
          style={{
            padding: "9px 20px",
            borderRadius: "24px",
            border: "none",
            fontSize: "14px",
            fontWeight: "600",
            cursor: "pointer",
            transition: "all 0.2s ease",
            background: activeTab === "orders" ? "var(--ink)" : "transparent",
            color: activeTab === "orders" ? "var(--white)" : "var(--muted)",
          }}
        >
          📋 My Trial Requests ({customerOrders.length})
        </button>
      </div>

      {/* SUCCESS CONFIRMATION SCREEN */}
      {successOrder && (
        <div className="success-banner">
          <div className="success-banner-icon">🎉</div>
          <h2>Bag It Request Submitted!</h2>
          <p>
            Request <strong>#{successOrder.id}</strong> has been sent to the store. Your selected sizes have been safely reserved for your visit.
          </p>
          <button
            className="primary"
            onClick={() => {
              setSuccessOrder(null);
              if (goProducts) goProducts("All");
              else setPage("products");
            }}
          >
            Explore More Products
          </button>
        </div>
      )}

      {error && <div className="error-badge">{error}</div>}

      {/* TAB 1: ACTIVE BAG */}
      {activeTab === "bag" && (
        <>
          {/* EMPTY CART */}
          {!cart.length && !successOrder ? (
            <div className="empty">
              <div className="empty-icon">🛍</div>
              <div className="empty-title">Your Bag It is empty.</div>
              <div className="empty-text">
                Explore the collection to add your favorite picks before visiting the store.
              </div>
              <button
                className="primary"
                onClick={() => {
                  if (goProducts) goProducts("All");
                  else setPage("products");
                }}
                style={{ marginTop: "20px" }}
              >
                Browse Products
              </button>
            </div>
          ) : null}

          {/* CART ITEMS LIST */}
          {cart.length > 0 && (
            <div className="cart-items-container">
              {cart.map((item, index) => (
                <div
                  key={`${item.productId}_${item.size}_${index}`}
                  className="cart-item-card"
                >
                  {/* IMAGE & DETAILS */}
                  <div className="cart-item-info">
                    {item.image ? (
                      <img
                        src={item.image}
                        alt={item.name}
                        className="cart-item-img"
                        onClick={() =>
                          setPreviewImage({
                            url: item.image,
                            title: item.name,
                          })
                        }
                        title="Click to zoom image"
                      />
                    ) : (
                      <div className="cart-item-placeholder">◈</div>
                    )}

                    <div>
                      <b className="cart-item-name">{item.name}</b>
                      <div className="cart-item-meta">
                        <span className="cart-size-pill">Size: {item.size}</span>
                        <span className="cart-unit-price">
                          ₹{item.price.toLocaleString("en-IN")} each
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* QUANTITY CONTROLS & ITEM TOTAL */}
                  <div className="cart-item-controls">
                    {/* QUANTITY STEPPER */}
                    <div className="cart-stepper">
                      <button
                        onClick={() => handleQuantityChange(index, -1)}
                        title="Decrease quantity"
                      >
                        -
                      </button>
                      <span>{item.quantity}</span>
                      <button
                        onClick={() => handleQuantityChange(index, 1)}
                        title="Increase quantity"
                      >
                        +
                      </button>
                    </div>

                    {/* LINE TOTAL */}
                    <span className="cart-line-total">
                      ₹{(item.price * item.quantity).toLocaleString("en-IN")}
                    </span>

                    {/* REMOVE BUTTON */}
                    <button
                      onClick={() => handleRemoveItem(index)}
                      className="cart-remove-btn"
                      title="Remove item from bag"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              ))}

              {/* ORDER SUMMARY & SUBMISSION */}
              <div className="cart-summary-box">
                <div className="summary-row">
                  <span className="summary-label">Total Estimated Value:</span>
                  <strong className="summary-total">
                    ₹{totalPrice.toLocaleString("en-IN")}
                  </strong>
                </div>

                <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
                  <button
                    className="primary"
                    style={{ flex: "1 1 220px" }}
                    onClick={handleSubmitOrder}
                    disabled={loading}
                  >
                    {loading ? "Submitting Bag It Request..." : "Send Bag It Request ↗"}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    onClick={handleClearBag}
                    disabled={loading}
                    style={{ padding: "12px 18px", borderRadius: "25px" }}
                    title="Empty all items from your Bag It"
                  >
                    🗑 Clear Bag
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* TAB 2: MY TRIAL REQUESTS (HYBRID LIVE QUEUE + PURCHASE RECEIPT LEDGER) */}
      {activeTab === "orders" && (
        <section>
          {customerOrders.length === 0 ? (
            <div className="empty">
              <div className="empty-icon">📋</div>
              <div className="empty-title">No trial requests yet.</div>
              <div className="empty-text">
                Add pieces to your bag and tap "Send Bag It Request" to reserve them in our fitting rooms.
              </div>
              <button
                className="primary"
                onClick={() => {
                  if (cart.length > 0) setActiveTab("bag");
                  else if (goProducts) goProducts("All");
                  else setPage("products");
                }}
                style={{ marginTop: "20px" }}
              >
                {cart.length > 0 ? "View Active Bag" : "Browse Products"}
              </button>
            </div>
          ) : (() => {
            const activeCount = customerOrders.filter((o) =>
              ["Pending", "Accepted", "Ready for Pickup"].includes(o.status)
            ).length;
            const completedCount = customerOrders.filter((o) => o.status === "Completed").length;
            const cancelledCount = customerOrders.filter((o) => o.status === "Cancelled").length;

            const filteredOrders = customerOrders.filter((o) => {
              if (orderFilter === "active") return ["Pending", "Accepted", "Ready for Pickup"].includes(o.status);
              if (orderFilter === "completed") return o.status === "Completed";
              if (orderFilter === "cancelled") return o.status === "Cancelled";
              return true;
            });

            return (
              <>
                {/* HYBRID SUB-FILTER PILLS */}
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "8px",
                    marginBottom: "20px",
                  }}
                >
                  {[
                    { key: "all", label: `All (${customerOrders.length})` },
                    { key: "active", label: `Active Trials (${activeCount})` },
                    { key: "completed", label: `Completed (${completedCount})` },
                    { key: "cancelled", label: `Cancelled (${cancelledCount})` },
                  ].map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setOrderFilter(tab.key)}
                      style={{
                        padding: "7px 14px",
                        borderRadius: "20px",
                        fontSize: "12.5px",
                        fontWeight: "600",
                        cursor: "pointer",
                        border: "1px solid var(--line)",
                        background: orderFilter === tab.key ? "var(--accent)" : "var(--white)",
                        color: orderFilter === tab.key ? "#ffffff" : "var(--ink)",
                        transition: "all 0.15s ease",
                      }}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {filteredOrders.length === 0 ? (
                  <div className="empty" style={{ padding: "36px 20px" }}>
                    <div className="empty-icon">🔍</div>
                    <div className="empty-title">No requests in this view.</div>
                    <div className="empty-text">
                      Switch filters above to view your other trial requests.
                    </div>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                    {filteredOrders.map((ord) => {
                      const isReady = ord.status === "Ready for Pickup";
                      const isCompleted = ord.status === "Completed";
                      const isCancelled = ord.status === "Cancelled";
                      const isExpired = isCancelled && ord.expires_at && new Date(ord.expires_at) <= new Date(ord.updated_at);

                      const finalPaid = ord.final_price != null ? Number(ord.final_price) : Number(ord.total_price);
                      const originalTotal = Number(ord.total_price);

                      return (
                        <div
                          key={ord.id}
                          className={`amazon-order-card ${isReady ? "is-ready" : ""}`}
                        >
                          {/* AMAZON-STYLE ORDER METADATA HEADER STRIP */}
                          <div className="amazon-order-header">
                            <div className="amazon-order-meta-grid">
                              <div>
                                <span className="amazon-meta-label">REQUEST PLACED</span>
                                <strong className="amazon-meta-value">
                                  {new Date(ord.created_at).toLocaleDateString()}
                                </strong>
                              </div>
                              <div>
                                <span className="amazon-meta-label">
                                  {isCompleted ? "FINAL PAID" : isCancelled ? "CHARGED" : "EST. BAG VALUE"}
                                </span>
                                <strong className="amazon-meta-value">
                                  {isCompleted ? (
                                    <>
                                      {finalPaid !== originalTotal && (
                                        <span style={{ textDecoration: "line-through", color: "var(--muted)", fontWeight: 500, marginRight: "6px" }}>
                                          ₹{originalTotal.toLocaleString("en-IN")}
                                        </span>
                                      )}
                                      <span style={{ color: "#15803d" }}>₹{finalPaid.toLocaleString("en-IN")}</span>
                                    </>
                                  ) : isCancelled ? (
                                    "₹0"
                                  ) : (
                                    `₹${originalTotal.toLocaleString("en-IN")}`
                                  )}
                                </strong>
                              </div>
                              <div>
                                <span className="amazon-meta-label">REQUEST ID</span>
                                <strong className="amazon-meta-value">#{ord.id}</strong>
                              </div>
                            </div>

                            <span
                              className={`amazon-status-pill status-${ord.status.replace(/\s+/g, "-")}`}
                            >
                              {ord.status === "Ready for Pickup" ? "✨ Ready to Try On!" : ord.status}
                            </span>
                          </div>

                          <div className="amazon-order-body">
                            {/* READY NOTIFICATION BANNER WITH STORE TIMING */}
                            {isReady && ord.expires_at && (
                              <div
                                style={{
                                  background: ord.is_deadline_updated ? "#f0fdf4" : "#ffffff",
                                  border: ord.is_deadline_updated ? "1.5px solid #22c55e" : "1px dashed #22c55e",
                                  borderRadius: "10px",
                                  padding: "12px 14px",
                                  margin: "0 0 14px",
                                  fontSize: "13px",
                                  color: "#166534",
                                  lineHeight: "1.5",
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", marginBottom: "4px" }}>
                                  <strong>🎉 Your pieces are waiting in the fitting room!</strong>
                                  {ord.is_deadline_updated && (
                                    <span
                                      style={{
                                        background: "#dcfce7",
                                        color: "#15803d",
                                        fontSize: "11px",
                                        fontWeight: "700",
                                        padding: "2px 8px",
                                        borderRadius: "12px",
                                        border: "1px solid #bbf7d0",
                                      }}
                                    >
                                      ⏱️ Reservation Updated
                                    </span>
                                  )}
                                </div>
                                ⏰ <strong>Hold Deadline:</strong> Reserved for {getTrialTimeframeLabel(ord)} (Valid until {new Date(ord.expires_at).toLocaleString()}) (Store Hours: 10:00 AM – 9:00 PM).
                                <br />
                                Visit the fitting room, mention Order #{ord.id}, try on, and pay only for what you take!
                              </div>
                            )}

                            {/* AUTO-CANCELLED EXPIRED BADGE */}
                            {isExpired && (
                              <div
                                style={{
                                  background: "#fff1f2",
                                  border: "1px solid #fecdd3",
                                  borderRadius: "8px",
                                  padding: "10px 14px",
                                  margin: "0 0 14px",
                                  fontSize: "13px",
                                  color: "#9f1239",
                                }}
                              >
                                ⚠️ <strong>Trial Window Expired:</strong> The {getTrialTimeframeLabel(ord)} reservation ended (held until {new Date(ord.expires_at).toLocaleString()}), and your request has been cancelled.
                              </div>
                            )}

                            {/* AMAZON-STYLE PRODUCT ROWS (ALL ORDER STATES) */}
                            <div className="amazon-items-list">
                              {ord.items?.map((it) => {
                                const boughtQty =
                                  it.purchased_quantity !== null && it.purchased_quantity !== undefined
                                    ? Number(it.purchased_quantity)
                                    : it.is_restocked || it.status === "restocked"
                                      ? 0
                                      : it.quantity;
                                const returnedQty = Math.max(0, it.quantity - boughtQty);
                                const itemPaid = Number(it.price) * boughtQty;
                                const isFullBuy = boughtQty === it.quantity;
                                const isFullReturn = boughtQty === 0;
                                const inCatalog = Boolean(it.product);
                                const stockAvailable = Number(it.available_stock ?? 0);
                                const hasPendingProposal =
                                  !(isCompleted || isCancelled) &&
                                  it.pending_exchange_status === "pending" &&
                                  Boolean(it.pending_exchange_size);

                                return (
                                  <div
                                    key={it.id}
                                    className={`amazon-item-row ${hasPendingProposal ? "has-proposal" : ""}`}
                                  >
                                    <div className="amazon-item-main-line">
                                    {/* THUMBNAIL + PRODUCT DETAILS */}
                                    <div className="amazon-item-left">
                                      {it.product_image ? (
                                        <img
                                          src={it.product_image}
                                          alt={it.product_name || "Piece"}
                                          className="amazon-item-thumb"
                                          onClick={() =>
                                            setPreviewImage({
                                              url: it.product_image,
                                              title: it.product_name || "Product Preview",
                                            })
                                          }
                                          title="Click to zoom image"
                                        />
                                      ) : (
                                        <div className="amazon-item-placeholder">◈</div>
                                      )}

                                      <div className="amazon-item-details">
                                        {inCatalog && goProducts ? (
                                          <button
                                            type="button"
                                            className="amazon-item-title-btn"
                                            onClick={() =>
                                              goProducts(
                                                it.product_category || "All",
                                                it.product_name || "",
                                                {
                                                  page: "cart",
                                                  tab: "orders",
                                                  filter: orderFilter,
                                                  label: "← Back to My Trial Requests",
                                                }
                                              )
                                            }
                                            title="Open product in catalog"
                                          >
                                            {it.product_name || "Piece"}
                                          </button>
                                        ) : (
                                          <strong className="amazon-item-title-plain">
                                            {it.product_name || "Piece"}
                                          </strong>
                                        )}

                                        <div className="amazon-item-submeta">
                                          <span>{it.product_category || "Fashion"}</span>
                                          <span>• Size {it.size}</span>
                                          <span>• Qty: {it.quantity}</span>
                                          <span>• ₹{Number(it.price).toLocaleString("en-IN")} each</span>
                                        </div>

                                        {/* OUTCOME BADGE */}
                                        <div className="amazon-item-badges">
                                          {isCompleted ? (
                                            isFullBuy ? (
                                              <span className="amazon-outcome-pill bought">
                                                ✓ Purchased {it.quantity > 1 ? `(${boughtQty})` : ""} • ₹{itemPaid.toLocaleString("en-IN")}
                                              </span>
                                            ) : isFullReturn ? (
                                              <span className="amazon-outcome-pill returned">
                                                ⟲ Not Purchased (Returned to Store) • ₹0
                                              </span>
                                            ) : (
                                              <>
                                                <span className="amazon-outcome-pill bought">
                                                  ✓ Bought {boughtQty} of {it.quantity} • ₹{itemPaid.toLocaleString("en-IN")}
                                                </span>
                                                <span className="amazon-outcome-pill returned">
                                                  ⟲ Returned {returnedQty}
                                                </span>
                                              </>
                                            )
                                          ) : isCancelled ? (
                                            <span className="amazon-outcome-pill returned">
                                              ⟲ Returned to Store
                                            </span>
                                          ) : (
                                            <span className="amazon-outcome-pill active">
                                              🛍 Reserved for In-Store Trial
                                            </span>
                                          )}
                                          {it.exchanged_from_size && (
                                            <span className="exchange-origin-tag">
                                              🔄 Swapped from Size {it.exchanged_from_size}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    </div>

                                    {/* ACTION BUTTONS: VIEW PRODUCT & BAG AGAIN */}
                                    <div className="amazon-item-actions">
                                      {inCatalog ? (
                                        <>
                                          {goProducts && (
                                            <button
                                              type="button"
                                              className="amazon-action-btn view"
                                              onClick={() =>
                                                goProducts(
                                                  it.product_category || "All",
                                                  it.product_name || "",
                                                  {
                                                    page: "cart",
                                                    tab: "orders",
                                                    filter: orderFilter,
                                                    label: "← Back to My Trial Requests",
                                                  }
                                                )
                                              }
                                            >
                                              View Product ↗
                                            </button>
                                          )}
                                          {(isCompleted || isCancelled) && (
                                            <button
                                              type="button"
                                              className="amazon-action-btn bag-again"
                                              disabled={stockAvailable <= 0}
                                              onClick={() => handleBagAgain(it)}
                                              title={
                                                stockAvailable > 0
                                                  ? `Add Size ${it.size} back to Bag It`
                                                  : `Size ${it.size} out of stock — use View Product to pick another size`
                                              }
                                            >
                                              {stockAvailable > 0
                                                ? `🛍 Bag Again (${it.size})`
                                                : `Out in ${it.size}`}
                                            </button>
                                          )}
                                        </>
                                      ) : (
                                        <span className="amazon-deleted-note">
                                          No longer in catalog
                                        </span>
                                      )}
                                    </div>
                                    </div>

                                    {hasPendingProposal && (
                                      <div className="customer-exchange-proposal-box">
                                        <div className="customer-exchange-proposal-text">
                                          <strong>🔄 Size Exchange Proposal:</strong> Store owner suggests{" "}
                                          <strong>Size {it.pending_exchange_size}</strong>{" "}
                                          {it.pending_exchange_qty < it.quantity
                                            ? `(${it.pending_exchange_qty} of ${it.quantity} units from Size ${it.size})`
                                            : `(replacing Size ${it.size})`}.{" "}
                                          Size {it.pending_exchange_size} is temporarily held for you.
                                        </div>
                                        <div className="customer-exchange-actions">
                                          <button
                                            type="button"
                                            className="customer-exchange-btn approve"
                                            disabled={respondingItemId === it.id}
                                            onClick={() => handleExchangeResponse(ord.id, it, "approve")}
                                          >
                                            {respondingItemId === it.id
                                              ? "Confirming..."
                                              : `✓ Approve Size ${it.pending_exchange_size}`}
                                          </button>
                                          <button
                                            type="button"
                                            className="customer-exchange-btn cancel"
                                            disabled={respondingItemId === it.id}
                                            onClick={() => handleExchangeResponse(ord.id, it, "cancel_order")}
                                          >
                                            ✕ Cancel Request
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            );
          })()}
        </section>
      )}

      {/* FULL IMAGE ZOOM MODAL */}
      {previewImage && (
        <ImageModal
          imageUrl={previewImage.url}
          title={previewImage.title}
          onClose={() => setPreviewImage(null)}
        />
      )}
    </main>
  );
}
