import React, { useState, useEffect } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { fetchOrders, updateOrderStatusWithItems, fetchStoreRevenue, fetchStoreConfig, updateStoreConfig, exchangeOrderItemSize } from "../services/api.js";
import ImageModal from "../components/ImageModal.jsx";

/**
 * StoreRequests Component:
 * Dedicated dashboard for Store Owners featuring:
 * 1. Revenue & Performance Analytics:
 *    - Total Revenue, Completed Trials, Items Sold, Items Restocked.
 *    - Period filters: This Month, This Week, All Time, or Custom Month.
 * 2. In-Store Trial Fulfillment & Restocking:
 *    - Per-item toggles: [Purchased] vs [Restock to Rack].
 *    - Automatic restocking of unpurchased items upon completion.
 *    - Total order cancellation automatically restocks all reserved items.
 */
export default function StoreRequests({ onOpenLogin }) {
  const { user, tokens } = useAuth();
  const { showToast } = useToast();
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [updatingId, setUpdatingId] = useState(null);
  const [previewImage, setPreviewImage] = useState(null);
  const [holdUpdateSuccess, setHoldUpdateSuccess] = useState({});

  // Per-order, per-item purchased quantities: { [orderId]: { [itemId]: number (0..item.quantity) } }
  const [itemDecisions, setItemDecisions] = useState({});

  // Resolve initial/current purchased quantity for an OrderItem
  const resolveItemPurchasedQty = (item) => {
    if (item.purchased_quantity !== null && item.purchased_quantity !== undefined) {
      return Math.max(0, Math.min(item.quantity, Number(item.purchased_quantity)));
    }
    if (item.is_restocked || item.status === "restocked") {
      return 0;
    }
    return item.quantity;
  };

  // Revenue analytics state
  const [revenueData, setRevenueData] = useState(null);
  const [revenuePeriod, setRevenuePeriod] = useState("this_month");
  const [customYear, setCustomYear] = useState(new Date().getFullYear());
  const [customMonth, setCustomMonth] = useState(new Date().getMonth() + 1);
  const [revenueLoading, setRevenueLoading] = useState(false);

  // Store dynamic trial policy state (Global default)
  const [policyValue, setPolicyValue] = useState(24);
  const [policyUnit, setPolicyUnit] = useState("hours");
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);
  const [policyMessage, setPolicyMessage] = useState(null);

  // Per-order duration override state: { [orderId]: { value: number, unit: 'minutes' | 'hours' } }
  const [orderHoldOverrides, setOrderHoldOverrides] = useState({});

  // Inline Size Exchange drawer state: { orderId, itemId, newSize, exchangeQty } | null
  const [swapDrawer, setSwapDrawer] = useState(null);
  const [swapSubmittingId, setSwapSubmittingId] = useState(null);

  const loadOrders = async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await fetchOrders(tokens?.access);
      setOrders(data);

      // Initialize purchased quantities for active orders:
      const initialDecisions = {};
      data.forEach((order) => {
        initialDecisions[order.id] = {};
        order.items.forEach((item) => {
          initialDecisions[order.id][item.id] = resolveItemPurchasedQty(item);
        });
      });
      setItemDecisions(initialDecisions);
    } catch (err) {
      setError(err.message || "Failed to load customer requests.");
    } finally {
      setLoading(false);
    }
  };

  const loadRevenue = async () => {
    if (!tokens?.access) return;
    try {
      setRevenueLoading(true);
      const data = await fetchStoreRevenue(
        revenuePeriod,
        tokens.access,
        revenuePeriod === "custom" ? customYear : null,
        revenuePeriod === "custom" ? customMonth : null
      );
      setRevenueData(data);
    } catch (err) {
      console.error("Revenue fetch error:", err);
    } finally {
      setRevenueLoading(false);
    }
  };

  const loadStoreConfig = async () => {
    if (!tokens?.access) return;
    try {
      setPolicyLoading(true);
      const data = await fetchStoreConfig(tokens.access);
      if (data?.trial_duration_value) {
        setPolicyValue(data.trial_duration_value);
      }
      if (data?.trial_duration_unit) {
        setPolicyUnit(data.trial_duration_unit);
      }
    } catch (err) {
      console.error("Config fetch error:", err);
    } finally {
      setPolicyLoading(false);
    }
  };

  const handleSavePolicy = async () => {
    if (!tokens?.access) return;
    try {
      setPolicySaving(true);
      setPolicyMessage(null);
      await updateStoreConfig(
        {
          trial_duration_value: policyValue,
          trial_duration_unit: policyUnit,
        },
        tokens.access
      );
      setPolicyMessage("✓ Saved!");
      setTimeout(() => setPolicyMessage(null), 3000);
    } catch (err) {
      alert(err.message || "Failed to update store policy.");
    } finally {
      setPolicySaving(false);
    }
  };

  const handleOrderHoldChange = (orderId, field, val) => {
    setOrderHoldOverrides((prev) => {
      const current = prev[orderId] || { value: policyValue, unit: policyUnit };
      return {
        ...prev,
        [orderId]: {
          ...current,
          [field]: field === "value" ? Math.max(1, parseInt(val) || 1) : val,
        },
      };
    });
  };

  const handleUpdateHoldDeadline = async (orderId) => {
    const override = orderHoldOverrides[orderId] || { value: policyValue, unit: policyUnit };
    try {
      setUpdatingId(orderId);
      const payload = {
        status: "Ready for Pickup",
        hold_duration_value: override.value,
        hold_duration_unit: override.unit,
      };
      const updated = await updateOrderStatusWithItems(orderId, payload, tokens?.access);
      setOrders((prev) =>
        prev.map((ord) => (ord.id === orderId ? { ...ord, ...updated } : ord))
      );
      setHoldUpdateSuccess((prev) => ({ ...prev, [orderId]: true }));
      setTimeout(() => {
        setHoldUpdateSuccess((prev) => ({ ...prev, [orderId]: false }));
      }, 4000);
      showToast("Trial reservation updated! Customer notified via email.", "success");
    } catch (err) {
      showToast(err.message || "Failed to update reservation deadline.", "error");
    } finally {
      setUpdatingId(null);
    }
  };

  useEffect(() => {
    if (tokens?.access) {
      loadOrders();
      loadRevenue();
      loadStoreConfig();
    }
  }, [tokens, revenuePeriod, customYear, customMonth]);

  // Set exact purchased quantity for an item (0..maxQty)
  const handleSetItemPurchasedQty = (orderId, itemId, maxQty, nextQty) => {
    const clamped = Math.max(0, Math.min(maxQty, Number(nextQty) || 0));
    setItemDecisions((prev) => ({
      ...prev,
      [orderId]: {
        ...(prev[orderId] || {}),
        [itemId]: clamped,
      },
    }));
  };

  // Submit status update with item actions
  const handleStatusChange = async (orderId, newStatus) => {
    const order = orders.find((o) => o.id === orderId);
    if (!order) return;

    if (newStatus === "Cancelled") {
      if (
        !window.confirm(
          `Are you sure you want to cancel Request #${orderId}? All reserved items will be automatically restocked into store inventory.`
        )
      ) {
        return;
      }
    }

    try {
      setUpdatingId(orderId);

      // Build item actions payload supporting both full & partial quantities
      const orderDecisions = itemDecisions[orderId] || {};
      const item_actions = order.items.map((item) => {
        const boughtQty =
          orderDecisions[item.id] !== undefined
            ? orderDecisions[item.id]
            : resolveItemPurchasedQty(item);
        const action =
          boughtQty === 0
            ? "restocked"
            : boughtQty < item.quantity
            ? "partial"
            : "purchased";
        return {
          item_id: item.id,
          action,
          purchased_quantity: boughtQty,
        };
      });

      // Attach custom or default hold duration when moving to Ready for Pickup
      const holdOverride = orderHoldOverrides[orderId] || { value: policyValue, unit: policyUnit };
      const isMovingToReady = newStatus === "Ready for Pickup";
      const payload = {
        status: newStatus,
        item_actions: newStatus === "Completed" ? item_actions : [],
        hold_duration_value: isMovingToReady ? holdOverride.value : undefined,
        hold_duration_unit: isMovingToReady ? holdOverride.unit : undefined,
        notify_ready: isMovingToReady,
      };

      const updated = await updateOrderStatusWithItems(orderId, payload, tokens?.access);

      setOrders((prev) =>
        prev.map((ord) => (ord.id === orderId ? { ...ord, ...updated } : ord))
      );

      if (isMovingToReady) {
        showToast("Items marked Ready for Try On! Customer notified via email.", "success");
      } else if (newStatus === "Accepted") {
        showToast("Order accepted! Customer notified via email.", "success");
      }

      // Re-synchronize purchased quantities from the updated order items
      if (updated?.items) {
        setItemDecisions((prev) => {
          const updatedOrderDecs = {};
          updated.items.forEach((it) => {
            updatedOrderDecs[it.id] = resolveItemPurchasedQty(it);
          });
          return {
            ...prev,
            [orderId]: updatedOrderDecs,
          };
        });
      }

      // Refresh revenue if completing or cancelling
      if (newStatus === "Completed" || newStatus === "Cancelled") {
        loadRevenue();
      }
    } catch (err) {
      alert(err.message || "Failed to update order status.");
    } finally {
      setUpdatingId(null);
    }
  };

  const openSwapDrawer = (orderId, item) => {
    if (swapDrawer?.itemId === item.id) {
      setSwapDrawer(null);
      return;
    }
    const stocks = item.all_size_stocks || {};
    const candidates = ["S", "M", "L", "XL"].filter((s) => s !== item.size);
    const firstAvailable = candidates.find((s) => (stocks[s] || 0) > 0) || candidates[0];
    setSwapDrawer({
      orderId,
      itemId: item.id,
      newSize: firstAvailable,
      exchangeQty: item.quantity,
    });
  };

  const handleSizeExchange = async (orderId, item, mode) => {
    try {
      setSwapSubmittingId(item.id);
      const payload =
        mode === "cancel_proposal"
          ? { item_id: item.id, mode: "cancel_proposal" }
          : {
              item_id: item.id,
              new_size: swapDrawer?.newSize,
              exchange_qty: swapDrawer?.exchangeQty || item.quantity,
              mode,
            };

      const updated = await exchangeOrderItemSize(orderId, payload, tokens?.access);
      setOrders((prev) => prev.map((ord) => (ord.id === orderId ? { ...ord, ...updated } : ord)));

      if (updated?.items) {
        setItemDecisions((prev) => {
          const synced = {};
          updated.items.forEach((it) => {
            synced[it.id] = resolveItemPurchasedQty(it);
          });
          return { ...prev, [orderId]: synced };
        });
      }

      setSwapDrawer(null);
      if (mode === "instant") {
        showToast("Size swapped immediately & inventory synced.", "success");
      } else if (mode === "propose") {
        showToast("Size exchange proposal sent! New size held awaiting customer approval.", "success");
      } else {
        showToast("Size proposal cancelled & pre-held unit returned to stock.", "info");
      }
    } catch (err) {
      showToast(err.message || "Could not process size exchange.", "error");
    } finally {
      setSwapSubmittingId(null);
    }
  };

  if (!user || user.role !== "store_owner") {
    return (
      <main className="page store-guard-panel">
        <div className="store-guard-icon">🔒</div>
        <h2>Store Owner Access Only</h2>
        <p className="store-guard-text">
          This portal is reserved for registered store owners to manage customer trial requests. Please sign in with your store owner credentials.
        </p>
        <button
          className="primary"
          onClick={() => onOpenLogin && onOpenLogin("login")}
        >
          Sign In ↗
        </button>
      </main>
    );
  }

  return (
    <main className="page store-page-wrap">
      {/* HEADER */}
      <div className="store-header-row">
        <div>
          <label>STORE OWNER PORTAL</label>
          <h1 className="store-header-title">
            Store Management & <em>Bag Requests.</em>
          </h1>
          <p className="store-header-sub">
            Inspect in-store trial requests, mark purchased items, restock unpurchased picks, and monitor total revenue.
          </p>
        </div>
        <button
          onClick={() => {
            loadOrders();
            loadRevenue();
            loadStoreConfig();
          }}
          className="secondary"
          style={{ padding: "10px 20px" }}
        >
          ↻ Refresh All
        </button>
      </div>

      {/* STORE TRIAL POLICY BANNER */}
      <section className="store-policy-banner">
        <div className="store-policy-info">
          <div className="store-policy-badge">⏱️ Store Trial Policy</div>
          <h3 className="store-policy-heading">Default Reservation Window</h3>
          <p className="store-policy-desc">
            Standard hold time when marking requests <strong>Ready for In-Store Try</strong>. (Can be overridden per-order below).
          </p>
        </div>

        <div className="store-policy-action-wrap">
          <div className="store-policy-input-group">
            <input
              type="number"
              min="1"
              max={policyUnit === "minutes" ? 1440 : 168}
              value={policyValue}
              onChange={(e) => setPolicyValue(Math.max(1, parseInt(e.target.value) || 1))}
              className="store-policy-number-input"
              disabled={policySaving || policyLoading}
              title="Enter hold duration"
            />
            <select
              value={policyUnit}
              onChange={(e) => setPolicyUnit(e.target.value)}
              className="store-policy-unit-select"
              disabled={policySaving || policyLoading}
            >
              <option value="minutes">Minutes</option>
              <option value="hours">Hours</option>
            </select>
          </div>

          <button
            onClick={handleSavePolicy}
            disabled={policySaving || policyLoading}
            className="store-policy-save-btn"
          >
            {policySaving ? "Saving..." : "Save Default Policy"}
          </button>

          {policyMessage && (
            <span className="store-policy-success-tag">{policyMessage}</span>
          )}
        </div>
      </section>

      {/* REVENUE & ANALYTICS DASHBOARD */}
      <section className="revenue-dashboard-panel">
        <div className="revenue-panel-header">
          <div>
            <h3 className="revenue-panel-title">
              Store Revenue & In-Store Trial <em>Performance.</em>
            </h3>
            <span className="revenue-panel-sub">
              Financial metrics from finalized trial purchases & active fitting queue
            </span>
          </div>

          {/* PERIOD FILTERS */}
          <div className="revenue-filters-row">
            {[
              { label: "This Month", key: "this_month" },
              { label: "This Week", key: "this_week" },
              { label: "All Time", key: "all" },
              { label: "Select Month", key: "custom" },
            ].map(({ label, key }) => (
              <button
                key={key}
                onClick={() => setRevenuePeriod(key)}
                className={`pill-filter-btn ${revenuePeriod === key ? "active" : ""}`}
                style={{
                  padding: "8px 18px",
                  borderRadius: "25px",
                  fontSize: "0.85rem",
                  fontWeight: "600",
                  cursor: "pointer",
                  border: "1px solid var(--line)",
                  background: revenuePeriod === key ? "var(--ink)" : "var(--paper-tint)",
                  color: revenuePeriod === key ? "#ffffff" : "var(--ink)",
                  transition: "all 0.2s ease",
                }}
              >
                {label}
              </button>
            ))}

            {/* CUSTOM MONTH/YEAR PICKER */}
            {revenuePeriod === "custom" && (
              <div style={{ display: "flex", gap: "6px", alignItems: "center", marginLeft: "6px" }}>
                <select
                  value={customMonth}
                  onChange={(e) => setCustomMonth(Number(e.target.value))}
                  className="revenue-select"
                >
                  {[
                    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
                    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
                  ].map((m, idx) => (
                    <option key={m} value={idx + 1}>{m}</option>
                  ))}
                </select>
                <select
                  value={customYear}
                  onChange={(e) => setCustomYear(Number(e.target.value))}
                  className="revenue-select"
                >
                  {[2025, 2026, 2027].map((y) => (
                    <option key={y} value={y}>{y}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>

        {/* METRICS CARDS */}
        <div className="revenue-grid">
          {/* TOTAL REALIZED REVENUE */}
          <div className="revenue-metric-card">
            <span className="revenue-metric-label">
              Realized Revenue
            </span>
            <div className="revenue-metric-val">
              ₹{revenueLoading ? "..." : (revenueData?.total_revenue || 0).toLocaleString("en-IN")}
            </div>
            <span className="revenue-metric-sub" style={{ color: "#15803d", fontWeight: "600" }}>✓ Finalized purchases</span>
          </div>

          {/* ACTIVE TRIAL QUEUE VALUE */}
          <div className="revenue-metric-card">
            <span className="revenue-metric-label">
              Active Queue Value
            </span>
            <div className="revenue-metric-val">
              ₹{orders
                .filter((o) => o.status === "Pending" || o.status === "Accepted" || o.status === "Ready for Pickup")
                .reduce((sum, o) => sum + Number(o.total_price), 0)
                .toLocaleString("en-IN")}
            </div>
            <span className="revenue-metric-sub">In-store prospective trials</span>
          </div>

          {/* COMPLETED ORDERS */}
          <div className="revenue-metric-card">
            <span className="revenue-metric-label">
              Completed Visits
            </span>
            <div className="revenue-metric-val">
              {revenueLoading ? "..." : (revenueData?.completed_orders_count || 0)}
            </div>
            <span className="revenue-metric-sub" style={{ color: "var(--accent)", fontWeight: "600" }}>Fulfilled trial orders</span>
          </div>

          {/* ITEMS SOLD & RESTOCKED */}
          <div className="revenue-metric-card">
            <span className="revenue-metric-label">
              Inventory Balance
            </span>
            <div style={{ fontSize: "1.4rem", fontWeight: "800", color: "var(--ink)", marginTop: "8px" }}>
              <span style={{ color: "#15803d" }}>+{revenueLoading ? "..." : (revenueData?.items_sold_count || 0)}</span>
              <span style={{ color: "var(--muted)", margin: "0 6px", fontSize: "1rem" }}>/</span>
              <span style={{ color: "#b45309" }}>{revenueLoading ? "..." : (revenueData?.items_restocked_count || 0)} restocked</span>
            </div>
            <span className="revenue-metric-sub">Sold vs returned to rack</span>
          </div>
        </div>
      </section>


      {/* FEEDBACK BADGES */}
      {loading && <p style={{ color: "var(--muted)", margin: "20px 0" }}>Loading requests...</p>}
      {error && <div className="error-badge">{error}</div>}

      {!loading && orders.length === 0 && (
        <div className="empty">
          <div className="empty-icon">📋</div>
          <div className="empty-title">No Bag It requests received yet.</div>
          <div className="empty-text">Customer requests will appear here in real-time.</div>
        </div>
      )}

      {/* ORDERS LIST */}
      <div>
        {orders.map((order) => {
          const isFinished = order.status === "Completed" || order.status === "Cancelled";
          const orderDecs = itemDecisions[order.id] || {};

          // Calculate live estimated bill and piece counts (supporting partial quantities)
          const calculatedBill = order.items.reduce((sum, item) => {
            const boughtQty =
              orderDecs[item.id] !== undefined
                ? orderDecs[item.id]
                : resolveItemPurchasedQty(item);
            return sum + Number(item.price) * boughtQty;
          }, 0);

          const purchasedCount = order.items.reduce((sum, it) => {
            const boughtQty =
              orderDecs[it.id] !== undefined
                ? orderDecs[it.id]
                : resolveItemPurchasedQty(it);
            return sum + boughtQty;
          }, 0);

          const restockedCount = order.items.reduce((sum, it) => {
            const boughtQty =
              orderDecs[it.id] !== undefined
                ? orderDecs[it.id]
                : resolveItemPurchasedQty(it);
            return sum + Math.max(0, it.quantity - boughtQty);
          }, 0);

          return (
            <article key={order.id} className="order-card" style={{ marginBottom: "28px" }}>
              {/* ORDER HEADER */}
              <div className="order-card-header">
                <div>
                  <h3 className="order-id-title">Request #{order.id}</h3>
                  <div className="order-customer-meta">
                    Customer: <strong>{order.customer_name}</strong> ({order.customer_email})
                    {order.customer_phone && ` • Phone: ${order.customer_phone}`}
                  </div>
                  <div className="order-date-text">
                    Placed on: {new Date(order.created_at).toLocaleString()}
                  </div>
                  {order.status === "Ready for Pickup" && order.expires_at && (
                    <div className="trial-timer-badge">
                      ⏰ Trial Deadline: Reserved until {new Date(order.expires_at).toLocaleString()}
                    </div>
                  )}
                  {order.status === "Cancelled" && order.expires_at && new Date(order.expires_at) <= new Date(order.updated_at) && (
                    <div className="trial-timer-badge expired">
                      ✕ Cancelled (Trial Window Expired)
                    </div>
                  )}
                </div>

                {/* STATUS & HOLD DURATION CONTROLLER */}
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  {(order.status === "Pending" || order.status === "Accepted" || order.status === "Ready for Pickup") && (
                    <div className="order-hold-pill" title="Customize trial reservation window for this customer">
                      <span className="order-hold-label">⏱️ Hold:</span>
                      <input
                        type="number"
                        min="1"
                        max={(orderHoldOverrides[order.id]?.unit || policyUnit) === "minutes" ? 1440 : 168}
                        value={orderHoldOverrides[order.id]?.value ?? policyValue}
                        onChange={(e) => handleOrderHoldChange(order.id, 'value', e.target.value)}
                        className="order-hold-input"
                        disabled={updatingId === order.id}
                        title="Custom duration value"
                      />
                      <select
                        value={orderHoldOverrides[order.id]?.unit ?? policyUnit}
                        onChange={(e) => handleOrderHoldChange(order.id, 'unit', e.target.value)}
                        className="order-hold-unit"
                        disabled={updatingId === order.id}
                        title="Duration unit"
                      >
                        <option value="minutes">m</option>
                        <option value="hours">h</option>
                      </select>
                      {order.status === "Ready for Pickup" && (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                          <button
                            type="button"
                            onClick={() => handleUpdateHoldDeadline(order.id)}
                            disabled={updatingId === order.id}
                            className="order-hold-update-btn"
                            title="Apply custom duration calculated from original reservation time"
                          >
                            {updatingId === order.id ? "..." : holdUpdateSuccess[order.id] ? "✓ Updated" : "Update"}
                          </button>
                          {holdUpdateSuccess[order.id] && (
                            <span style={{ fontSize: "11px", color: "#15803d", fontWeight: "600", whiteSpace: "nowrap" }}>
                              ✉️ Mail sent
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="order-status-wrap">
                    <span className="order-status-label">Status:</span>
                    <select
                      value={order.status}
                      disabled={updatingId === order.id || isFinished}
                      onChange={(e) => handleStatusChange(order.id, e.target.value)}
                      className={`status-dropdown status-${order.status.replace(/\s+/g, "-")}`}
                      title={
                        isFinished
                          ? `Request #${order.id} is ${order.status} and locked`
                          : "Update request status"
                      }
                    >
                      <option value="Pending">Pending</option>
                      <option value="Accepted">Accepted</option>
                      <option value="Ready for Pickup">Ready for In-Store Try</option>
                      <option value="Completed">Completed</option>
                      <option value="Cancelled">Cancelled</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* IN-STORE TRIAL CHECKLIST GUIDE (IF READY/ACCEPTED) */}
              {!isFinished && (
                <div className="trial-checkout-guide">
                  <span>
                    🛍️ <strong>Trial Checkout:</strong> Check off items customer buys vs items to restock back to the rack.
                  </span>
                  <span style={{ fontWeight: "700" }}>
                    Purchased: {purchasedCount} | To Restock: {restockedCount}
                  </span>
                </div>
              )}

              {/* ORDER ITEMS */}
              <div className="order-items-list">
                {order.items.map((item) => {
                  const boughtQty =
                    orderDecs[item.id] !== undefined
                      ? orderDecs[item.id]
                      : resolveItemPurchasedQty(item);
                  const restockQty = Math.max(0, item.quantity - boughtQty);
                  const isAllBought = boughtQty === item.quantity;
                  const isAllRestocked = boughtQty === 0;
                  const isPartial = boughtQty > 0 && boughtQty < item.quantity;
                  const isPendingProposal = item.pending_exchange_status === "pending";
                  const isDrawerOpen = swapDrawer?.itemId === item.id;
                  const sizeStocks = item.all_size_stocks || {};
                  const otherSizes = ["S", "M", "L", "XL"].filter((s) => s !== item.size);

                  return (
                    <div key={item.id} className="order-item-row order-item-row-wrap">
                      <div className="order-item-main-line">
                      <div className="order-item-left">
                        {item.product_image ? (
                          <img
                            src={item.product_image}
                            alt={item.product_name}
                            onClick={() =>
                              setPreviewImage({
                                url: item.product_image,
                                title: item.product_name,
                              })
                            }
                            title="Click to view full image"
                            className="order-item-thumb"
                          />
                        ) : (
                          <div className="order-item-thumb-placeholder">◈</div>
                        )}

                        <div>
                          <div className="order-item-name">{item.product_name}</div>
                          <div className="order-item-cat">
                            Category: {item.product_category}
                          </div>
                          {item.exchanged_from_size && (
                            <span className="exchange-origin-tag">
                              🔄 Swapped from {item.exchanged_from_size}
                            </span>
                          )}
                          {isPendingProposal && (
                            <div className="exchange-pending-inline">
                              <span className="exchange-pending-pill">
                                ⏳ Awaiting Customer Approval: {item.size} → {item.pending_exchange_size} ({item.pending_exchange_qty})
                              </span>
                              <button
                                type="button"
                                className="swap-cancel-prop-btn"
                                disabled={swapSubmittingId === item.id}
                                onClick={() => handleSizeExchange(order.id, item, "cancel_proposal")}
                              >
                                {swapSubmittingId === item.id ? "..." : "Cancel Proposal"}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* SIZE, QUANTITY & RESTOCK CONTROLS */}
                      <div className="order-item-right" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                        <span className="order-item-size-badge">
                          Size: {item.size}
                        </span>

                        {!isFinished && item.product && !isPendingProposal && (
                          <button
                            type="button"
                            className={`swap-size-trigger-btn ${isDrawerOpen ? "active" : ""}`}
                            onClick={() => openSwapDrawer(order.id, item)}
                            title="Exchange requested size (in-store or ask customer approval)"
                          >
                            🔄 {isDrawerOpen ? "Close Swap" : "Swap Size"}
                          </button>
                        )}

                        <span className="order-item-qty">
                          Qty: <strong>{item.quantity}</strong>
                        </span>

                        <span className="order-item-price">
                          ₹{(Number(item.price) * (isFinished ? resolveItemPurchasedQty(item) : boughtQty)).toLocaleString("en-IN")}
                        </span>

                        {/* FULFILLMENT / RESTOCK CONTROL */}
                        {isFinished ? (
                          <span
                            className={`order-item-decision-pill ${
                              isAllRestocked
                                ? "restocked"
                                : isPartial
                                ? "partial"
                                : "purchased"
                            }`}
                          >
                            {isAllRestocked
                              ? item.quantity > 1
                                ? `⟲ Restocked (${item.quantity})`
                                : "⟲ Restocked to Rack"
                              : isPartial
                              ? `✓ Bought ${boughtQty} of ${item.quantity} • ⟲ Restocked ${restockQty}`
                              : item.quantity > 1
                              ? `✓ Purchased (${item.quantity})`
                              : "✓ Purchased"}
                          </span>
                        ) : item.quantity > 1 ? (
                          <div className="qty-checkout-controls">
                            <div className="qty-checkout-stepper">
                              <button
                                type="button"
                                className="qty-checkout-step-btn"
                                disabled={boughtQty <= 0}
                                onClick={() =>
                                  handleSetItemPurchasedQty(order.id, item.id, item.quantity, boughtQty - 1)
                                }
                                title="Decrease purchased quantity"
                              >
                                -
                              </button>
                              <span className="qty-checkout-count">
                                Bought: {boughtQty}/{item.quantity}
                              </span>
                              <button
                                type="button"
                                className="qty-checkout-step-btn"
                                disabled={boughtQty >= item.quantity}
                                onClick={() =>
                                  handleSetItemPurchasedQty(order.id, item.id, item.quantity, boughtQty + 1)
                                }
                                title="Increase purchased quantity"
                              >
                                +
                              </button>
                            </div>

                            <div className="order-item-decision-toggle">
                              <button
                                type="button"
                                onClick={() =>
                                  handleSetItemPurchasedQty(order.id, item.id, item.quantity, item.quantity)
                                }
                                className={`decision-toggle-btn ${
                                  isAllBought ? "bought-active" : "bought-inactive"
                                }`}
                              >
                                All {item.quantity}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  handleSetItemPurchasedQty(order.id, item.id, item.quantity, 0)
                                }
                                className={`decision-toggle-btn ${
                                  isAllRestocked ? "restock-active" : "restock-inactive"
                                }`}
                              >
                                None
                              </button>
                            </div>

                            <span
                              className={`qty-checkout-restock-tag ${
                                restockQty > 0 ? "has-restock" : "no-restock"
                              }`}
                            >
                              {restockQty > 0 ? `⟲ Restock: ${restockQty}` : "✓ Keep All"}
                            </span>
                          </div>
                        ) : (
                          <div className="order-item-decision-toggle">
                            <button
                              type="button"
                              onClick={() => handleSetItemPurchasedQty(order.id, item.id, 1, 1)}
                              className={`decision-toggle-btn ${
                                isAllBought ? "bought-active" : "bought-inactive"
                              }`}
                            >
                              ✓ Bought
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSetItemPurchasedQty(order.id, item.id, 1, 0)}
                              className={`decision-toggle-btn ${
                                isAllRestocked ? "restock-active" : "restock-inactive"
                              }`}
                            >
                              ⟲ Restock
                            </button>
                          </div>
                        )}
                      </div>
                      </div>

                      {/* INLINE SIZE EXCHANGE DRAWER */}
                      {isDrawerOpen && !isFinished && (
                        <div className="store-swap-drawer">
                          <div className="store-swap-fields">
                            <div className="store-swap-field">
                              <span className="store-swap-label">New Size:</span>
                              <div className="store-swap-size-pills">
                                {otherSizes.map((sz) => {
                                  const avail = sizeStocks[sz] ?? 0;
                                  const selected = swapDrawer?.newSize === sz;
                                  return (
                                    <button
                                      key={sz}
                                      type="button"
                                      disabled={avail === 0}
                                      className={`store-swap-size-pill ${selected ? "selected" : ""}`}
                                      onClick={() =>
                                        setSwapDrawer((prev) => ({ ...prev, newSize: sz }))
                                      }
                                      title={avail === 0 ? `Size ${sz} is out of stock` : `${avail} in stock`}
                                    >
                                      {sz} <small>({avail})</small>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

                            {item.quantity > 1 && (
                              <div className="store-swap-field">
                                <span className="store-swap-label">Units to Swap:</span>
                                <div className="qty-checkout-stepper">
                                  <button
                                    type="button"
                                    className="qty-checkout-step-btn"
                                    disabled={(swapDrawer?.exchangeQty || 1) <= 1}
                                    onClick={() =>
                                      setSwapDrawer((prev) => ({
                                        ...prev,
                                        exchangeQty: Math.max(1, (prev?.exchangeQty || 1) - 1),
                                      }))
                                    }
                                  >
                                    -
                                  </button>
                                  <span className="qty-checkout-count">
                                    {swapDrawer?.exchangeQty}/{item.quantity}
                                  </span>
                                  <button
                                    type="button"
                                    className="qty-checkout-step-btn"
                                    disabled={(swapDrawer?.exchangeQty || 1) >= item.quantity}
                                    onClick={() =>
                                      setSwapDrawer((prev) => ({
                                        ...prev,
                                        exchangeQty: Math.min(item.quantity, (prev?.exchangeQty || 1) + 1),
                                      }))
                                    }
                                  >
                                    +
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>

                          <div className="store-swap-actions">
                            <button
                              type="button"
                              className="swap-mode-btn instant"
                              disabled={
                                swapSubmittingId === item.id ||
                                (sizeStocks[swapDrawer?.newSize] ?? 0) < (swapDrawer?.exchangeQty || 1)
                              }
                              onClick={() => handleSizeExchange(order.id, item, "instant")}
                              title="Customer agreed in fitting room: swap immediately & update stock"
                            >
                              {swapSubmittingId === item.id ? "Swapping..." : "✓ Swap Now (In-Store)"}
                            </button>

                            <button
                              type="button"
                              className="swap-mode-btn propose"
                              disabled={
                                swapSubmittingId === item.id ||
                                (sizeStocks[swapDrawer?.newSize] ?? 0) < (swapDrawer?.exchangeQty || 1)
                              }
                              onClick={() => handleSizeExchange(order.id, item, "propose")}
                              title="Pre-hold new size and email customer to approve or cancel in My Trial Requests"
                            >
                              {swapSubmittingId === item.id ? "Sending..." : "✉️ Ask Approval"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* FOOTER & TOTAL BILL SUMMARY */}
              <div className="order-footer" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
                <div>
                  <span style={{ color: "var(--muted)", fontSize: "0.9rem" }}>Original Bag Total: </span>
                  <strong
                    style={{
                      textDecoration:
                        isFinished &&
                        order.final_price != null &&
                        Number(order.final_price) !== Number(order.total_price)
                          ? "line-through"
                          : "none",
                      color: "#64748b",
                    }}
                  >
                    ₹{Number(order.total_price).toLocaleString("en-IN")}
                  </strong>
                </div>

                {/* FINAL PAID BILL (ONLY WHEN COMPLETED OR CANCELLED) */}
                {isFinished && order.final_price != null ? (
                  <div style={{ textAlign: "right" }}>
                    <span style={{ fontSize: "0.9rem", color: order.status === "Cancelled" ? "#dc2626" : "#10b981", fontWeight: "700" }}>
                      {order.status === "Cancelled" ? "Final Bill (Cancelled): " : "Final Bill Paid: "}
                    </span>
                    <strong style={{ fontSize: "1.2rem", color: "#0f172a" }}>
                      ₹{Number(order.final_price).toLocaleString("en-IN")}
                    </strong>
                  </div>
                ) : !isFinished ? (
                  <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                    <div style={{ textAlign: "right" }}>
                      <span style={{ fontSize: "0.85rem", color: "#64748b" }}>Calculated Trial Bill: </span>
                      <strong style={{ fontSize: "1.15rem", color: "#0f172a" }}>
                        ₹{calculatedBill.toLocaleString("en-IN")}
                      </strong>
                    </div>

                    <button
                      className="primary"
                      disabled={
                        updatingId === order.id ||
                        order.items.some((it) => it.pending_exchange_status === "pending")
                      }
                      onClick={() => handleStatusChange(order.id, "Completed")}
                      style={{ padding: "8px 16px", fontSize: "0.9rem" }}
                      title={
                        order.items.some((it) => it.pending_exchange_status === "pending")
                          ? "Awaiting customer approval on a proposed size exchange"
                          : "Complete order and restock unpurchased pieces"
                      }
                    >
                      {updatingId === order.id ? "Processing..." : "✓ Complete & Restock Others"}
                    </button>
                  </div>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>

      {/* FULL IMAGE PREVIEW MODAL */}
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
