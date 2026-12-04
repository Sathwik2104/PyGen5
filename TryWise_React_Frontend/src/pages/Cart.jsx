import React, { useState, useEffect } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { createOrder, fetchOrders, addToCloudCart, removeFromCloudCart } from "../services/api.js";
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

export default function Cart({ cart, setCart, setPage, goProducts, onOpenLogin }) {
  const { user, tokens } = useAuth();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [successOrder, setSuccessOrder] = useState(null);
  const [previewImage, setPreviewImage] = useState(null);
  const [customerOrders, setCustomerOrders] = useState([]);
  const [activeTab, setActiveTab] = useState(cart.length > 0 ? "bag" : "orders");
  const [orderFilter, setOrderFilter] = useState("all");

  useEffect(() => {
    if (user && tokens?.access) {
      fetchOrders(tokens.access)
        .then((data) => {
          setCustomerOrders(data);
          if (cart.length === 0 && data && data.length > 0) {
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
            onClick={() => onOpenLogin && onOpenLogin("customer")}
            style={{ padding: "12px 28px", borderRadius: "25px" }}
          >
            Log In as Customer ↗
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

                <button
                  className="primary full"
                  onClick={handleSubmitOrder}
                  disabled={loading}
                >
                  {loading ? "Submitting Bag It Request..." : "Send Bag It Request ↗"}
                </button>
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
                          style={{
                            background: isReady ? "#f0fdf4" : "var(--white)",
                            border: isReady ? "1.5px solid #86efac" : "1px solid var(--line)",
                            borderRadius: "14px",
                            padding: "20px",
                            boxShadow: "0 4px 14px rgba(0,0,0,0.03)",
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "10px", marginBottom: "12px" }}>
                            <div>
                              <strong style={{ fontSize: "16px" }}>Request #{ord.id}</strong>
                              <span style={{ fontSize: "13px", color: "var(--muted)", marginLeft: "10px" }}>
                                {new Date(ord.created_at).toLocaleDateString()}
                              </span>
                            </div>

                            <span
                              style={{
                                padding: "4px 12px",
                                borderRadius: "20px",
                                fontSize: "12px",
                                fontWeight: "700",
                                background:
                                  ord.status === "Ready for Pickup"
                                    ? "#dcfce7"
                                    : ord.status === "Accepted"
                                      ? "#ede9fe"
                                      : ord.status === "Completed"
                                        ? "#e0f2fe"
                                        : ord.status === "Cancelled"
                                          ? "#fee2e2"
                                          : "#fef3c7",
                                color:
                                  ord.status === "Ready for Pickup"
                                    ? "#15803d"
                                    : ord.status === "Accepted"
                                      ? "#6d28d9"
                                      : ord.status === "Completed"
                                        ? "#0369a1"
                                        : ord.status === "Cancelled"
                                          ? "#b91c1c"
                                          : "#b45309",
                              }}
                            >
                              {ord.status === "Ready for Pickup" ? "✨ Ready to Try On!" : ord.status}
                            </span>
                          </div>

                          {/* READY NOTIFICATION BANNER WITH STORE TIMING */}
                          {isReady && ord.expires_at && (
                            <div
                              style={{
                                background: ord.is_deadline_updated ? "#f0fdf4" : "#ffffff",
                                border: ord.is_deadline_updated ? "1.5px solid #22c55e" : "1px dashed #22c55e",
                                borderRadius: "10px",
                                padding: "12px 14px",
                                margin: "10px 0 14px",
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
                                margin: "10px 0 14px",
                                fontSize: "13px",
                                color: "#9f1239",
                              }}
                            >
                              ⚠️ <strong>Trial Window Expired:</strong> The {getTrialTimeframeLabel(ord)} reservation ended (held until {new Date(ord.expires_at).toLocaleString()}), and your request has been cancelled.
                            </div>
                          )}

                          {/* ITEMS LIST: DETAILED PURCHASE VS RETURN BREAKDOWN FOR COMPLETED, CLEAN CHIPS FOR ACTIVE/CANCELLED */}
                          {isCompleted ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px" }}>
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

                                return (
                                  <div
                                    key={it.id}
                                    style={{
                                      display: "flex",
                                      justifyContent: "space-between",
                                      alignItems: "center",
                                      flexWrap: "wrap",
                                      gap: "8px",
                                      background: "var(--paper)",
                                      border: "1px solid var(--line)",
                                      borderRadius: "10px",
                                      padding: "10px 14px",
                                      fontSize: "13px",
                                    }}
                                  >
                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                      <strong>{it.product_name || "Piece"}</strong>
                                      <span style={{ color: "var(--muted)", fontSize: "12px" }}>
                                        (Size {it.size}) • Requested: {it.quantity}
                                      </span>
                                    </div>

                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                      {isFullBuy ? (
                                        <span
                                          style={{
                                            background: "#dcfce7",
                                            color: "#15803d",
                                            padding: "3px 10px",
                                            borderRadius: "12px",
                                            fontSize: "11.5px",
                                            fontWeight: "700",
                                          }}
                                        >
                                          ✓ Purchased {it.quantity > 1 ? `(${boughtQty})` : ""}
                                        </span>
                                      ) : isFullReturn ? (
                                        <span
                                          style={{
                                            background: "#fef3c7",
                                            color: "#b45309",
                                            padding: "3px 10px",
                                            borderRadius: "12px",
                                            fontSize: "11.5px",
                                            fontWeight: "700",
                                          }}
                                        >
                                          ⟲ Not Purchased (Returned to Store)
                                        </span>
                                      ) : (
                                        <>
                                          <span
                                            style={{
                                              background: "#dcfce7",
                                              color: "#15803d",
                                              padding: "3px 10px",
                                              borderRadius: "12px",
                                              fontSize: "11.5px",
                                              fontWeight: "700",
                                            }}
                                          >
                                            ✓ Bought {boughtQty} of {it.quantity}
                                          </span>
                                          <span
                                            style={{
                                              background: "#fef3c7",
                                              color: "#b45309",
                                              padding: "3px 10px",
                                              borderRadius: "12px",
                                              fontSize: "11.5px",
                                              fontWeight: "700",
                                            }}
                                          >
                                            ⟲ Returned {returnedQty}
                                          </span>
                                        </>
                                      )}

                                      <strong style={{ minWidth: "66px", textAlign: "right", color: isFullReturn ? "var(--muted)" : "var(--ink)" }}>
                                        ₹{itemPaid.toLocaleString("en-IN")}
                                      </strong>
                                    </div>
                                  </div>
                                );
                              })}

                              {/* COMPLETED RECEIPT SUMMARY */}
                              <div
                                style={{
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  flexWrap: "wrap",
                                  gap: "8px",
                                  borderTop: "1px dashed var(--line)",
                                  marginTop: "6px",
                                  paddingTop: "10px",
                                  fontSize: "13px",
                                }}
                              >
                                <span style={{ color: "var(--muted)" }}>
                                  Original Bag Value:{" "}
                                  <span style={{ textDecoration: finalPaid !== originalTotal ? "line-through" : "none" }}>
                                    ₹{originalTotal.toLocaleString("en-IN")}
                                  </span>
                                </span>
                                <span style={{ color: "#15803d", fontWeight: "700", fontSize: "14px" }}>
                                  Final Paid in Store: ₹{finalPaid.toLocaleString("en-IN")}
                                </span>
                              </div>
                            </div>
                          ) : (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px" }}>
                              {ord.items?.map((it) => (
                                <span
                                  key={it.id}
                                  style={{
                                    background: "var(--paper)",
                                    border: "1px solid var(--line)",
                                    borderRadius: "8px",
                                    padding: "6px 10px",
                                    fontSize: "12px",
                                  }}
                                >
                                  {it.product_name || "Piece"} (Size {it.size}) × {it.quantity}
                                  {isCancelled && " • Returned to Store"}
                                </span>
                              ))}
                            </div>
                          )}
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
