import React, { useState, useEffect, useRef, useMemo } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { fetchProducts, updateProductStock, deleteProduct } from "../services/api.js";
import ImageModal from "../components/ImageModal.jsx";
import EditProductModal from "../components/EditProductModal.jsx";
import { recordProductVisit } from "../services/recentHistory.js";

/**
 * Products Page Component:
 * - Customers: Browse collection, pick clothing sizes (with <5 low-stock alert,
 *   hidden exact count when >=5), preview images, and add to "Bag It".
 * - Store Owners: View exact inventory quantities per size (S, M, L, XL),
 *   use inline [+] / [-] buttons to instantly adjust stock, edit product info/prices,
 *   add new products, or delete items.
 */
const roundPriceStep = (value) => {
  if (!Number.isFinite(value) || value <= 0) return 100;
  if (value < 1500) return Math.max(100, Math.round(value / 100) * 100);
  if (value < 5000) return Math.round(value / 500) * 500;
  return Math.round(value / 1000) * 1000;
};

const formatRupeeLabel = (val) => `₹${val.toLocaleString("en-IN")}`;

const buildDynamicPriceBrackets = (prices) => {
  const valid = prices
    .map((p) => Number(p))
    .filter((p) => Number.isFinite(p) && p > 0)
    .sort((a, b) => a - b);

  const base = [{ key: "all", label: "All", min: null, max: null }];
  if (valid.length < 2) return base;

  const minPrice = valid[0];
  const maxPrice = valid[valid.length - 1];
  if (maxPrice - minPrice < 100) return base;

  let t1 = roundPriceStep(valid[Math.floor((valid.length - 1) / 3)]);
  let t2 = roundPriceStep(valid[Math.floor(((valid.length - 1) * 2) / 3)]);

  if (t1 < minPrice) {
    t1 = roundPriceStep(minPrice + (maxPrice - minPrice) * 0.33);
  }

  if (t1 >= t2 || t2 >= maxPrice) {
    const mid = roundPriceStep(valid[Math.floor(valid.length / 2)]);
    const split = mid > minPrice && mid < maxPrice ? mid : roundPriceStep((minPrice + maxPrice) / 2);
    if (split <= minPrice || split >= maxPrice) return base;
    return [
      ...base,
      { key: `under_${split}`, label: `Under ${formatRupeeLabel(split)}`, min: null, max: split },
      { key: `above_${split}`, label: `${formatRupeeLabel(split)}+`, min: split, max: null },
    ];
  }

  const candidates = [
    { key: `under_${t1}`, label: `Under ${formatRupeeLabel(t1)}`, min: null, max: t1 },
    { key: `${t1}_${t2}`, label: `${formatRupeeLabel(t1)} – ${formatRupeeLabel(t2)}`, min: t1, max: t2 },
    { key: `above_${t2}`, label: `${formatRupeeLabel(t2)}+`, min: t2, max: null },
  ];

  const populated = candidates.filter((b) =>
    valid.some((p) => (b.min === null || p >= b.min) && (b.max === null || p <= b.max))
  );

  return [...base, ...populated];
};

export default function Products({
  category,
  setCategory,
  cart = [],
  addToCart,
  updateCartQty,
  onOpenAddProduct,
  onOpenLogin,
  searchQuery: externalSearchQuery = "",
  setSearchQuery: setExternalSearchQuery,
  returnOrigin = null,
  onBack = null,
  featuredProductId = null,
}) {
  const { user, tokens } = useAuth();
  const isStoreOwner = user?.role === "store_owner";

  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [selectedSizes, setSelectedSizes] = useState({});
  const [addedProductId, setAddedProductId] = useState(null);
  // Expand from 1200px (3 cols) to 1460px (4 cols) when store catalog has > 9 items,
  // and latch it so clicking categories or live-typing search never shrinks/jumps the layout.
  const [isExpandedLayout, setIsExpandedLayout] = useState(false);
  const catalogSizeCheckedRef = useRef(false);
  const { showToast } = useToast();

  // Handle adding/incrementing/decrementing item in Bag It per product + size
  const handleProductBagStep = (product, size, delta) => {
    const stockForSize = product[`size_${size.toLowerCase()}`] || 0;
    const itemPayload = {
      productId: product.id,
      name: product.name,
      category: product.category,
      price: Number(product.price),
      image: product.image,
      size,
      availableStock: stockForSize,
    };

    if (delta > 0) {
      recordProductVisit(product, user?.id || user?.email);
    }

    const res = updateCartQty
      ? updateCartQty(itemPayload, delta)
      : addToCart
      ? addToCart(itemPayload)
      : { ok: false };

    if (!res || !res.ok) {
      if (res?.reason === "stock") {
        showToast(`Only ${stockForSize} available in stock for Size ${size}.`, "error");
      }
      return;
    }

    const pulseKey = `${product.id}_${size}`;
    if (delta > 0) {
      setAddedProductId(pulseKey);
      showToast(
        res.qty === 1
          ? `Added ${product.name} (Size ${size}) to your Bag It!`
          : `Updated ${product.name} (Size ${size}) to ${res.qty} in Bag It.`,
        "success"
      );
      setTimeout(() => {
        setAddedProductId((prev) => (prev === pulseKey ? null : prev));
      }, 900);
    } else if (res.qty === 0) {
      showToast(`Removed ${product.name} (Size ${size}) from Bag It.`, "info");
    } else {
      showToast(`Updated ${product.name} (Size ${size}) to ${res.qty} in Bag It.`, "info");
    }
  };

  // Image modal state
  const [previewImage, setPreviewImage] = useState(null);

  // Product being edited by store owner
  const [editingProduct, setEditingProduct] = useState(null);

  // Stock updating loader indicator per product
  const [stockUpdating, setStockUpdating] = useState({});

  // Search state: typed input & active debounced/submitted search query
  const [searchInput, setSearchInput] = useState(externalSearchQuery || "");
  const [searchQuery, setSearchQuery] = useState(externalSearchQuery || "");

  // Sort & Dynamic Price Range filter state
  const [sortBy, setSortBy] = useState("newest");
  const [catalogPrices, setCatalogPrices] = useState([]);
  const [pricePreset, setPricePreset] = useState("all");
  const [minPriceInput, setMinPriceInput] = useState("");
  const [maxPriceInput, setMaxPriceInput] = useState("");
  const [activeMinPrice, setActiveMinPrice] = useState(null);
  const [activeMaxPrice, setActiveMaxPrice] = useState(null);
  const [pinnedProductId, setPinnedProductId] = useState(featuredProductId);

  useEffect(() => {
    setPinnedProductId(featuredProductId);
  }, [featuredProductId]);

  const dynamicPriceBrackets = buildDynamicPriceBrackets(catalogPrices);

  // Pin clicked carousel product cleanly at position #1 while keeping full catalog visible
  const displayedProducts = useMemo(() => {
    if (!pinnedProductId) return products;
    const idx = products.findIndex((p) => p.id === pinnedProductId);
    if (idx <= 0) return products;
    const target = products[idx];
    return [target, ...products.slice(0, idx), ...products.slice(idx + 1)];
  }, [products, pinnedProductId]);

  // Synchronize when external search query changes (e.g. from Chatbot recommendation link)
  useEffect(() => {
    if (externalSearchQuery !== undefined && externalSearchQuery !== searchQuery) {
      setSearchInput(externalSearchQuery);
      setSearchQuery(externalSearchQuery);
    }
  }, [externalSearchQuery]);

  const activeCategory =
    typeof category === "string" && (category === "Women" || category === "Men")
      ? category
      : "All";

  const loadProducts = async (
    cat = activeCategory,
    search = searchQuery,
    maxP = activeMaxPrice,
    minP = activeMinPrice,
    sort = sortBy
  ) => {
    try {
      setLoading(true);
      setError(null);
      const data = await fetchProducts(cat, search, maxP, minP, sort);
      setProducts(data);

      const isUnfilteredAll = cat === "All" && !search && maxP === null && minP === null;
      if (isUnfilteredAll) {
        catalogSizeCheckedRef.current = true;
        setIsExpandedLayout(data.length > 9);
        setCatalogPrices(data.map((p) => Number(p.price)));
      } else if (data.length > 9) {
        setIsExpandedLayout(true);
      }

      if (!isUnfilteredAll && !catalogSizeCheckedRef.current) {
        catalogSizeCheckedRef.current = true;
        fetchProducts("All", "")
          .then((allData) => {
            if (Array.isArray(allData)) {
              setIsExpandedLayout(allData.length > 9);
              setCatalogPrices(allData.map((p) => Number(p.price)));
            }
          })
          .catch(() => {});
      }

      // Initialize default selected size for each product (pick first available in-stock size)
      const initialSizes = {};
      data.forEach((p) => {
        const availableSize =
          p.size_s > 0 ? "S" : p.size_m > 0 ? "M" : p.size_l > 0 ? "L" : p.size_xl > 0 ? "XL" : "S";
        initialSizes[p.id] = availableSize;
      });
      setSelectedSizes(initialSizes);
    } catch (err) {
      setError(err.message || "Failed to load products.");
    } finally {
      setLoading(false);
    }
  };

  // Live type-ahead: 250ms debounce as user types
  useEffect(() => {
    const timer = setTimeout(() => {
      const trimmed = searchInput.trim();
      if (trimmed !== searchQuery) {
        setPinnedProductId(null);
      }
      setSearchQuery(trimmed);
      if (setExternalSearchQuery && externalSearchQuery !== trimmed) {
        setExternalSearchQuery(trimmed);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Load products whenever category, search query, sort, price filters, or user changes
  useEffect(() => {
    if (user) {
      loadProducts(activeCategory, searchQuery, activeMaxPrice, activeMinPrice, sortBy);
    }
  }, [category, searchQuery, activeMinPrice, activeMaxPrice, sortBy, user]);

  // Manual search submit (Search button or Enter key - instant execution)
  const handleSearchSubmit = (e) => {
    if (e) e.preventDefault();
    const trimmed = searchInput.trim();
    setSearchQuery(trimmed);
    if (setExternalSearchQuery) {
      setExternalSearchQuery(trimmed);
    }
    loadProducts(activeCategory, trimmed, activeMaxPrice, activeMinPrice, sortBy);
  };

  // Clear search only
  const handleClearSearch = () => {
    setSearchInput("");
    setSearchQuery("");
    if (setExternalSearchQuery) {
      setExternalSearchQuery("");
    }
  };

  // Apply dynamic price preset pill
  const handlePricePreset = (presetKey) => {
    const chosen = dynamicPriceBrackets.find((b) => b.key === presetKey) || {
      key: "all",
      min: null,
      max: null,
    };
    setPricePreset(chosen.key);
    setMinPriceInput(chosen.min !== null ? String(chosen.min) : "");
    setMaxPriceInput(chosen.max !== null ? String(chosen.max) : "");
    setActiveMinPrice(chosen.min);
    setActiveMaxPrice(chosen.max);
  };

  // Apply custom min/max price range
  const handleCustomPriceApply = (e) => {
    e.preventDefault();
    const parsedMin = minPriceInput !== "" ? Math.max(0, Number(minPriceInput)) : null;
    const parsedMax = maxPriceInput !== "" ? Math.max(0, Number(maxPriceInput)) : null;
    if (parsedMin !== null && parsedMax !== null && parsedMin > parsedMax) {
      setActiveMinPrice(parsedMax);
      setActiveMaxPrice(parsedMin);
      setMinPriceInput(String(parsedMax));
      setMaxPriceInput(String(parsedMin));
    } else {
      setActiveMinPrice(parsedMin);
      setActiveMaxPrice(parsedMax);
    }
    setPricePreset(parsedMin === null && parsedMax === null ? "all" : "custom");
  };

  // Clear all active filters (search + price + sort)
  const handleResetAllFilters = () => {
    setSearchInput("");
    setSearchQuery("");
    if (setExternalSearchQuery) {
      setExternalSearchQuery("");
    }
    setSortBy("newest");
    handlePricePreset("all");
  };

  // Handle customer choosing a size
  const handleSelectSize = (product, size) => {
    setSelectedSizes((prev) => ({
      ...prev,
      [product.id]: size,
    }));
    recordProductVisit(product, user?.id || user?.email);
  };

  // Store Owner: Quick inline stock adjustment
  const handleStockChange = async (productId, sizeKey, delta) => {
    const product = products.find((p) => p.id === productId);
    if (!product) return;

    const currentVal = product[sizeKey] || 0;
    const newVal = Math.max(0, currentVal + delta);
    if (newVal === currentVal) return;

    try {
      setStockUpdating((prev) => ({ ...prev, [`${productId}_${sizeKey}`]: true }));
      await updateProductStock(productId, { [sizeKey]: newVal }, tokens?.access);
      setProducts((prev) =>
        prev.map((p) => (p.id === productId ? { ...p, [sizeKey]: newVal } : p))
      );
    } catch (err) {
      alert(err.message || "Failed to update stock.");
    } finally {
      setStockUpdating((prev) => ({ ...prev, [`${productId}_${sizeKey}`]: false }));
    }
  };

  // Store Owner: Delete product
  const handleDeleteProduct = async (productId, productName) => {
    if (!window.confirm(`Are you sure you want to delete "${productName}" from the store?`)) {
      return;
    }

    try {
      await deleteProduct(productId, tokens?.access);
      const nextProducts = products.filter((p) => p.id !== productId);
      setProducts(nextProducts);

      // Re-evaluate catalog layout threshold & dynamic price brackets after product deletion
      if (activeCategory === "All" && !searchQuery && activeMinPrice === null && activeMaxPrice === null) {
        setIsExpandedLayout(nextProducts.length > 9);
        setCatalogPrices(nextProducts.map((p) => Number(p.price)));
      } else {
        fetchProducts("All", "")
          .then((allData) => {
            if (Array.isArray(allData)) {
              setIsExpandedLayout(allData.length > 9);
              setCatalogPrices(allData.map((p) => Number(p.price)));
            }
          })
          .catch(() => {});
      }
    } catch (err) {
      alert(err.message || "Failed to delete product.");
    }
  };

  // Helper to determine customer stock text and availability for selected size
  const getStockInfo = (product, size) => {
    const field = `size_${size.toLowerCase()}`;
    const count = product[field] || 0;

    if (count === 0) {
      return { status: "out_of_stock", text: `Out of Stock in Size ${size}`, isAvailable: false };
    }
    if (count < 5) {
      // Urgency alert: exact count shown when under 5
      return {
        status: "low_stock",
        text: `⚡ Only ${count} left in Size ${size}!`,
        isAvailable: true,
        count,
      };
    }
    // Clean "In Stock" when 5 or more (exact count hidden from customer)
    return { status: "in_stock", text: `In Stock (Size ${size})`, isAvailable: true, count };
  };

  // Guard: unauthenticated guests must sign in to browse collection
  if (!user) {
    return (
      <main className="page" style={{ maxWidth: "600px", margin: "60px auto", textAlign: "center" }}>
        <div className="empty" style={{ padding: "50px 30px" }}>
          <div style={{ fontSize: "2.8rem", marginBottom: "12px" }}>🔒</div>
          <label>MEMBERS EXCLUSIVE</label>
          <h2 style={{ fontSize: "28px", margin: "12px 0 8px" }}>Sign In to Explore Collection</h2>
          <p style={{ color: "var(--muted)", marginBottom: "24px", lineHeight: "1.6" }}>
            Log in to view the full TryWise collection, check real-time store inventory, and Bag It for in-store trial.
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
    <main
      className="page products-page-shell"
      style={{
        maxWidth: isExpandedLayout ? "1460px" : "1200px",
        margin: "0 auto",
        padding: isExpandedLayout ? "40px 4vw" : "40px 6vw",
        transition: "max-width 0.25s ease",
      }}
    >
      {returnOrigin && onBack && (
        <div className="products-back-bar">
          <button
            type="button"
            className="products-back-btn"
            onClick={onBack}
          >
            {returnOrigin.label || "← Back to My Trial Requests"}
          </button>
        </div>
      )}

      <div className="products-header">
        <div>
          <label>TRYWISE COLLECTION</label>
          <h1>
            Products <em>you'll want.</em>
          </h1>
          <p>
            {isStoreOwner
              ? "Manage store inventory, adjust size counts, and add new products."
              : "Browse the collection and Bag It before your store visit."}
          </p>
        </div>

        {/* STORE OWNER ACTION: ADD PRODUCT BUTTON */}
        {isStoreOwner && (
          <button className="primary" onClick={onOpenAddProduct}>
            + Add New Product
          </button>
        )}
      </div>

      {/* SEARCH AND FILTERS TOOLBAR */}
      <div className="products-toolbar">
        {/* CATEGORY FILTERS */}
        <div className="filters">
          {["All", "Women", "Men"].map((item) => (
            <button
              key={item}
              className={activeCategory === item ? "sel" : ""}
              onClick={() => {
                setPinnedProductId(null);
                setCategory(item);
              }}
            >
              {item}
            </button>
          ))}
        </div>

        {/* SEARCH FORM (LIVE TYPE-AHEAD + SEARCH BUTTON) */}
        <form className="products-search-form" onSubmit={handleSearchSubmit}>
          <div className="search-input-wrapper">
            <span className="search-icon">🔍</span>
            <input
              type="text"
              className="search-input"
              placeholder={`Search in ${activeCategory === "All" ? "all products" : activeCategory + " collection"}...`}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              aria-label="Search products"
            />
            {searchInput && (
              <button
                type="button"
                className="search-clear-btn"
                onClick={handleClearSearch}
                title="Clear search"
                aria-label="Clear search"
              >
                ✕
              </button>
            )}
          </div>
          <button type="submit" className="search-submit-btn" title="Search products">
            Search
          </button>
        </form>
      </div>

      {/* SORT & PRICE RANGE BAR */}
      <div className="products-filter-bar">
        {/* DYNAMIC PRICE PRESETS + CUSTOM MIN/MAX */}
        <div className="price-filter-group">
          <span className="filter-bar-label">Price:</span>
          {dynamicPriceBrackets.map((preset) => (
            <button
              key={preset.key}
              type="button"
              className={`price-preset-btn ${pricePreset === preset.key ? "active" : ""}`}
              onClick={() => handlePricePreset(preset.key)}
            >
              {preset.label}
            </button>
          ))}

          <form className="custom-price-form" onSubmit={handleCustomPriceApply}>
            <input
              type="number"
              min="0"
              placeholder="Min ₹"
              value={minPriceInput}
              onChange={(e) => setMinPriceInput(e.target.value)}
              className="custom-price-input"
              aria-label="Minimum price"
            />
            <span className="custom-price-sep">–</span>
            <input
              type="number"
              min="0"
              placeholder="Max ₹"
              value={maxPriceInput}
              onChange={(e) => setMaxPriceInput(e.target.value)}
              className="custom-price-input"
              aria-label="Maximum price"
            />
            <button type="submit" className="custom-price-apply-btn">
              Apply
            </button>
          </form>
        </div>

        {/* SORT SELECTOR */}
        <div className="sort-filter-group">
          <label htmlFor="products-sort-select" className="filter-bar-label">
            Sort By:
          </label>
          <select
            id="products-sort-select"
            value={sortBy}
            onChange={(e) => {
              setPinnedProductId(null);
              setSortBy(e.target.value);
            }}
            className="products-sort-select"
          >
            <option value="newest">Newest Arrivals</option>
            <option value="price_asc">Price: Low to High</option>
            <option value="price_desc">Price: High to Low</option>
            <option value="name_asc">Name: A to Z</option>
            <option value="name_desc">Name: Z to A</option>
          </select>
        </div>
      </div>

      {/* ACTIVE SEARCH / FILTER STATUS BANNER */}
      {(searchQuery || activeMinPrice !== null || activeMaxPrice !== null) && (
        <div className="search-status-banner">
          <span>
            Showing{" "}
            {searchQuery ? (
              <>
                results for <strong>"{searchQuery}"</strong>{" "}
              </>
            ) : null}
            in <strong>{activeCategory}</strong>
            {(activeMinPrice !== null || activeMaxPrice !== null) && (
              <>
                {" "}
                • Price:{" "}
                <strong>
                  {activeMinPrice !== null ? `₹${activeMinPrice.toLocaleString("en-IN")}` : "₹0"}
                  {" – "}
                  {activeMaxPrice !== null ? `₹${activeMaxPrice.toLocaleString("en-IN")}` : "Any"}
                </strong>
              </>
            )}{" "}
            ({products.length} {products.length === 1 ? "product" : "products"} found)
          </span>
          <button
            type="button"
            className="search-status-clear-btn"
            onClick={handleResetAllFilters}
            title="Clear all active filters"
          >
            Clear Filters ✕
          </button>
        </div>
      )}

      {loading && <p style={{ color: "var(--muted)", margin: "20px 0" }}>Loading collection...</p>}
      {error && <div className="error-badge">{error}</div>}

      {!loading && products.length === 0 && (
        <div className="empty">
          <div className="empty-icon">{searchQuery || activeMinPrice !== null || activeMaxPrice !== null ? "🔍" : "🛍"}</div>
          <div className="empty-title">
            {searchQuery
              ? `No products found matching "${searchQuery}" in ${activeCategory}`
              : activeMinPrice !== null || activeMaxPrice !== null
              ? `No products found in this price range (${activeCategory})`
              : "No products found in this category."}
          </div>
          <div className="empty-text">
            {searchQuery || activeMinPrice !== null || activeMaxPrice !== null
              ? "Try adjusting your search keyword, widening your price range, or resetting filters."
              : isStoreOwner
              ? "Click '+ Add New Product' above to stock your store!"
              : "Check back soon for new arrivals."}
          </div>
          {(searchQuery || activeMinPrice !== null || activeMaxPrice !== null) && (
            <button
              className="primary"
              onClick={handleResetAllFilters}
              style={{ marginTop: "18px", padding: "10px 24px", borderRadius: "25px" }}
            >
              Reset Filters & Show All
            </button>
          )}
        </div>
      )}

      {/* ADAPTIVE PRODUCT GRID: 3 cols (1200px) when catalog <= 9, latched 4 cols (1460px) when > 9 */}
      <div className={`grid ${isExpandedLayout ? "grid-4" : "grid-3"}`}>
        {displayedProducts.map((product) => {
          const isFeatured = pinnedProductId === product.id;
          const currentSize = selectedSizes[product.id] || "S";
          const stockInfo = getStockInfo(product, currentSize);
          const maxStockForSize = product[`size_${currentSize.toLowerCase()}`] || 0;
          const baggedForProduct = cart.filter((c) => c.productId === product.id);
          const inBagItem = baggedForProduct.find((c) => c.size === currentSize);
          const qtyInBag = inBagItem ? inBagItem.quantity : 0;
          const pulseKey = `${product.id}_${currentSize}`;

          return (
            <article className={`product-card ${isFeatured ? "is-featured" : ""}`} key={product.id}>
              {/* IMAGE / THUMBNAIL (CLICK TO ZOOM) */}
              <div
                className={`product-img-box ${product.image ? "clickable" : ""}`}
                onClick={() => {
                  recordProductVisit(product, user?.id || user?.email);
                  if (product.image) {
                    setPreviewImage({
                      url: product.image,
                      title: product.name,
                    });
                  }
                }}
              >
                {product.image ? (
                  <img src={product.image} alt={product.name} />
                ) : (
                  <span className="product-placeholder">◈</span>
                )}

                <span className="badge-category">{product.category}</span>

                {isFeatured && (
                  <span className="badge-featured">✦ Selected Pick</span>
                )}

                {product.image && (
                  <span className="badge-zoom">🔍 Zoom</span>
                )}
              </div>

              {/* CARD DETAILS */}
              <div className="product-info">
                <div className="product-title-row">
                  <h3 className="product-title">{product.name}</h3>
                  <div className="price-display-wrap">
                    {product.original_price && Number(product.original_price) > Number(product.price) && (
                      <span className="product-original-price">
                        ₹{Number(product.original_price).toLocaleString("en-IN")}
                      </span>
                    )}
                    <span className="product-price-tag">
                      ₹{Number(product.price).toLocaleString("en-IN")}
                    </span>
                    {product.original_price && Number(product.original_price) > Number(product.price) && (
                      <span className="sale-discount-tag">
                        {product.discount_percent || Math.round(((product.original_price - product.price) / product.original_price) * 100)}% OFF
                      </span>
                    )}
                  </div>
                </div>

                {/* STORE OWNER CONTROLS (FULL INVENTORY TRANSPARENCY & ADJUSTERS) */}
                {isStoreOwner ? (
                  <div className="store-inventory-panel">
                    <div className="store-inv-header">
                      <span>Manage Size Stock</span>
                      <div className="store-owner-btn-group" style={{ display: "flex", gap: "6px" }}>
                        <button
                          onClick={() => setEditingProduct(product)}
                          className="product-edit-btn"
                          title="Edit product details, image, or price"
                        >
                          ✏️ Edit
                        </button>
                        <button
                          onClick={() => handleDeleteProduct(product.id, product.name)}
                          className="product-delete-btn"
                          title="Delete product"
                        >
                          🗑 Delete
                        </button>
                      </div>
                    </div>


                    <div className="inventory-grid">
                      {[
                        { label: "S", key: "size_s" },
                        { label: "M", key: "size_m" },
                        { label: "L", key: "size_l" },
                        { label: "XL", key: "size_xl" },
                      ].map(({ label, key }) => {
                        const qty = product[key] || 0;
                        const statusClass = qty === 0 ? "zero" : qty < 5 ? "low" : "ok";
                        return (
                          <div key={key} className="inventory-cell">
                            <span className="inv-size-tag">{label}</span>
                            <span className={`inv-qty-num ${statusClass}`}>{qty}</span>
                            <div className="inv-stepper-row">
                              <button
                                className="inv-step-btn"
                                onClick={() => handleStockChange(product.id, key, -1)}
                                disabled={qty <= 0 || stockUpdating[`${product.id}_${key}`]}
                                title="Decrease stock"
                              >
                                -
                              </button>
                              <button
                                className="inv-step-btn"
                                onClick={() => handleStockChange(product.id, key, 1)}
                                disabled={stockUpdating[`${product.id}_${key}`]}
                                title="Increase stock"
                              >
                                +
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  /* CUSTOMER CONTROLS (SIZE SELECTOR, URGENCY STOCK BADGES & INLINE BAG STEPPER) */
                  <div className="size-selector-wrap">
                    <div className="size-selector-header">
                      <span className="size-selector-label">Select Size:</span>
                      {baggedForProduct.length > 0 && (
                        <span className="size-inbag-summary" title="Sizes currently in your Bag It">
                          In Bag: {baggedForProduct.map((b) => `${b.size}×${b.quantity}`).join(", ")}
                        </span>
                      )}
                    </div>
                    <div className="size-btn-group">
                      {["S", "M", "L", "XL"].map((size) => {
                        const count = product[`size_${size.toLowerCase()}`] || 0;
                        const isOut = count === 0;
                        const isSelected = currentSize === size;
                        const baggedSizeItem = baggedForProduct.find((b) => b.size === size);
                        const baggedSizeQty = baggedSizeItem ? baggedSizeItem.quantity : 0;

                        return (
                          <button
                            key={size}
                            onClick={() => !isOut && handleSelectSize(product, size)}
                            disabled={isOut}
                            title={
                              isOut
                                ? `Size ${size} Out of Stock`
                                : baggedSizeQty > 0
                                ? `Size ${size} (${baggedSizeQty} in Bag)`
                                : `Select Size ${size}`
                            }
                            className={`size-picker-btn ${isSelected ? "active" : ""} ${baggedSizeQty > 0 ? "has-in-bag" : ""}`}
                          >
                            <span>{size}</span>
                            {baggedSizeQty > 0 && (
                              <span className="size-bag-dot">{baggedSizeQty}</span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {/* DYNAMIC STOCK VISIBILITY BADGE */}
                    <div className="stock-badge-container">
                      {stockInfo.status === "low_stock" && (
                        <span className="stock-pill low-stock">
                          {stockInfo.text}
                        </span>
                      )}
                      {stockInfo.status === "in_stock" && (
                        <span className="stock-pill in-stock">
                          ✓ {stockInfo.text}
                        </span>
                      )}
                      {stockInfo.status === "out_of_stock" && (
                        <span className="stock-pill out-of-stock">
                          ✕ {stockInfo.text}
                        </span>
                      )}
                    </div>

                    {/* + BAG IT BUTTON OR INLINE QUANTITY STEPPER */}
                    {qtyInBag > 0 ? (
                      <div className={`product-bag-stepper ${addedProductId === pulseKey ? "is-pulsed" : ""}`}>
                        <button
                          type="button"
                          className="product-bag-step-btn"
                          onClick={() => handleProductBagStep(product, currentSize, -1)}
                          title={qtyInBag === 1 ? `Remove Size ${currentSize} from Bag` : "Decrease quantity"}
                        >
                          −
                        </button>
                        <span className="product-bag-step-label">
                          ✓ {qtyInBag} in Bag (Size {currentSize})
                        </span>
                        <button
                          type="button"
                          className="product-bag-step-btn"
                          onClick={() => handleProductBagStep(product, currentSize, 1)}
                          disabled={qtyInBag >= maxStockForSize}
                          title={
                            qtyInBag >= maxStockForSize
                              ? `Max ${maxStockForSize} available in Size ${currentSize}`
                              : "Increase quantity"
                          }
                        >
                          +
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => handleProductBagStep(product, currentSize, 1)}
                        disabled={!stockInfo.isAvailable}
                        className="btn-bag-it"
                      >
                        {stockInfo.isAvailable
                          ? `+ Bag It (Size ${currentSize})`
                          : "Sold Out"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {/* FULL IMAGE MODAL */}
      {previewImage && (
        <ImageModal
          imageUrl={previewImage.url}
          title={previewImage.title}
          onClose={() => setPreviewImage(null)}
        />
      )}

      {/* STORE OWNER: EDIT PRODUCT MODAL */}
      {editingProduct && (
        <EditProductModal
          product={editingProduct}
          close={() => setEditingProduct(null)}
          onProductUpdated={(updated) => {
            const nextList = products.map((p) => (p.id === updated.id ? { ...p, ...updated } : p));
            setProducts(nextList);
            if (activeCategory === "All" && !searchQuery && activeMinPrice === null && activeMaxPrice === null) {
              setCatalogPrices(nextList.map((p) => Number(p.price)));
            } else {
              fetchProducts("All", "")
                .then((allData) => {
                  if (Array.isArray(allData)) {
                    setCatalogPrices(allData.map((p) => Number(p.price)));
                  }
                })
                .catch(() => {});
            }
          }}
        />
      )}
    </main>
  );
}

