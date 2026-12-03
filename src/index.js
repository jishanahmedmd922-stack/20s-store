
function json(data, status = 200, extraHeaders = {}) {
  return Response.json(data, {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders
    }
  });
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  return base64url(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(value)
    )
  );
}

async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;

  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/20s_admin=([^;]+)/);

  if (!match) return false;

  const parts = match[1].split(".");
  if (parts.length !== 2) return false;

  const [payload, signature] = parts;
  const expected = await sign(payload, env.ADMIN_PASSWORD);

  if (signature !== expected) return false;

  try {
    const expiry = Number(
      atob(payload.replace(/-/g, "+").replace(/_/g, "/"))
    );

    return expiry > Date.now();
  } catch {
    return false;
  }
}

async function ensureProductsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      image TEXT DEFAULT '',
      category TEXT DEFAULT 'Shirts',
      collection TEXT DEFAULT 'THE ESSENTIALS',
      description TEXT DEFAULT '',
      sizes TEXT DEFAULT 'S,M,L,XL',
      stock INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
}

async function ensureOrderTables(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      address TEXT NOT NULL,
      delivery_area TEXT DEFAULT '',
      total_amount REAL DEFAULT 0,
      delivery_charge REAL DEFAULT 0,
      weight_kg REAL DEFAULT 1,
      payment_method TEXT DEFAULT '',
      sender_number TEXT DEFAULT '',
      transaction_id TEXT DEFAULT '',
      payment_status TEXT DEFAULT 'Pending Verification',
      status TEXT DEFAULT 'Pending Payment',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_name TEXT DEFAULT '',
      quantity INTEGER DEFAULT 1,
      size TEXT DEFAULT '',
      price REAL DEFAULT 0
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      method TEXT NOT NULL,
      sender_number TEXT,
      transaction_id TEXT,
      amount REAL NOT NULL DEFAULT 0,
      status TEXT DEFAULT 'Pending Verification',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
}

function calculateDeliveryCharge(area, weight) {
  const kg = Math.max(1, Number(weight) || 1);
  const isDhaka = String(area).toLowerCase().includes("dhaka");

  if (kg <= 1) {
    return isDhaka ? 100 : 130;
  }

  if (kg <= 3) {
    return isDhaka
      ? 100 + (kg - 1) * 20
      : 130 + (kg - 1) * 20;
  }

  if (kg <= 10) {
    return isDhaka ? 150 : 200;
  }

  return (isDhaka ? 150 : 200) + (kg - 10) * 5;
}

function generateOrderId() {
  const date = new Date()
    .toISOString()
    .slice(0, 10)
    .replace(/-/g, "");

  const random = crypto.randomUUID()
    .replace(/-/g, "")
    .slice(0, 6)
    .toUpperCase();

  return `20S-${date}-${random}`;
}

async function createOrder(request, env) {
  try {
    await ensureProductsTable(env);
    await ensureOrderTables(env);

    const data = await request.json();

    if (
      !data.customer_name ||
      !data.phone ||
      !data.address ||
      !Array.isArray(data.items) ||
      data.items.length === 0
    ) {
      return json({
        success: false,
        message: "Please complete all required fields"
      }, 400);
    }

    const orderId = generateOrderId();
    const weight = Math.max(1, Number(data.weight_kg) || 1);
    const deliveryCharge = calculateDeliveryCharge(
      data.delivery_area,
      weight
    );

    let subtotal = 0;
    const orderItems = [];

    for (const item of data.items) {
      const product = await env.DB.prepare(
        "SELECT id, name, price, stock FROM products WHERE id = ?"
      ).bind(String(item.product_id)).first();

      if (!product) {
        return json({
          success: false,
          message: "Product not found"
        }, 404);
      }

      const quantity = Math.floor(Number(item.quantity));

      if (!Number.isInteger(quantity) || quantity < 1) {
        return json({
          success: false,
          message: "Invalid product quantity"
        }, 400);
      }

      if (Number(product.stock) < quantity) {
        return json({
          success: false,
          message: `${product.name} is out of stock`
        }, 400);
      }

      const price = Number(product.price);
      subtotal += price * quantity;

      orderItems.push({
        product_id: product.id,
        product_name: product.name,
        quantity,
        size: String(item.size || ""),
        price
      });
    }

    const paymentMethod = String(data.payment_method || "");
    const senderNumber = String(data.sender_number || "");
    const transactionId = String(data.transaction_id || "");

    if (!paymentMethod || !senderNumber || !transactionId) {
      return json({
        success: false,
        message: "Payment information is required"
      }, 400);
    }

    const codAmount = subtotal;

    await env.DB.prepare(`
      INSERT INTO orders (
        id, customer_name, phone, address,
        delivery_area, total_amount, delivery_charge,
        weight_kg, payment_method, sender_number,
        transaction_id, payment_status, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      orderId,
      String(data.customer_name),
      String(data.phone),
      String(data.address),
      String(data.delivery_area || ""),
      subtotal,
      deliveryCharge,
      weight,
      paymentMethod,
      senderNumber,
      transactionId,
      "Pending Verification",
      "Pending Payment Verification"
    ).run();

    for (const item of orderItems) {
      await env.DB.prepare(`
        INSERT INTO order_items (
          order_id, product_id, product_name,
          quantity, size, price
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).bind(
        orderId,
        item.product_id,
        item.product_name,
        item.quantity,
        item.size,
        item.price
      ).run();
    }

    await env.DB.prepare(`
      INSERT INTO payments (
        order_id, method, sender_number,
        transaction_id, amount, status
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
      orderId,
      paymentMethod,
      senderNumber,
      transactionId,
      deliveryCharge,
      "Pending Verification"
    ).run();

    return json({
      success: true,
      message: "Order submitted successfully",
      order_id: orderId,
      subtotal,
      delivery_charge: deliveryCharge,
      cod_amount: codAmount,
      status: "Pending Payment Verification"
    }, 201);

  } catch (error) {
    return json({
      success: false,
      message: "Could not submit order",
      error: error.message
    }, 500);
  }
}

async function trackOrder(request, env) {
  try {
    await ensureOrderTables(env);

    const url = new URL(request.url);
    const orderId = url.searchParams.get("order_id");
    const phone = url.searchParams.get("phone");

    if (!orderId || !phone) {
      return json({
        success: false,
        message: "Order ID and phone number are required"
      }, 400);
    }

    const order = await env.DB.prepare(`
      SELECT
        id AS order_id,
        customer_name,
        phone,
        total_amount,
        delivery_charge,
        payment_status,
        status,
        created_at
      FROM orders
      WHERE id = ? AND phone = ?
    `).bind(orderId, phone).first();

    if (!order) {
      return json({
        success: false,
        message: "Order not found. Please check your details."
      }, 404);
    }

    const items = await env.DB.prepare(`
      SELECT product_name, quantity, size, price
      FROM order_items
      WHERE order_id = ?
    `).bind(orderId).all();

    return json({
      success: true,
      order,
      items: items.results || []
    });

  } catch (error) {
    return json({
      success: false,
      message: "Could not track order",
      error: error.message
    }, 500);
  }
}

async function getAdminOrders(request, env) {
  if (!(await isAdmin(request, env))) {
    return json({
      success: false,
      message: "Unauthorized"
    }, 401);
  }

  try {
    await ensureOrderTables(env);

    const result = await env.DB.prepare(`
      SELECT
        o.*,
        p.method AS payment_method,
        p.sender_number,
        p.transaction_id,
        p.amount AS advance_amount,
        p.status AS payment_status
      FROM orders o
      LEFT JOIN payments p ON p.order_id = o.id
      ORDER BY o.created_at DESC
    `).all();

    return json({
      success: true,
      orders: result.results || []
    });

  } catch (error) {
    return json({
      success: false,
      message: "Could not load orders",
      error: error.message
    }, 500);
  }
}

async function updateOrderStatus(request, env, orderId) {
  if (!(await isAdmin(request, env))) {
    return json({
      success: false,
      message: "Unauthorized"
    }, 401);
  }

  try {
    const data = await request.json();
    const allowed = [
      "Pending Payment Verification",
      "Confirmed",
      "Processing",
      "Shipped",
      "Delivered",
      "Cancelled"
    ];

    if (!allowed.includes(data.status)) {
      return json({
        success: false,
        message: "Invalid order status"
      }, 400);
    }

    const result = await env.DB.prepare(`
      UPDATE orders SET status = ?
      WHERE id = ?
    `).bind(data.status, orderId).run();

    if (!result.meta.changes) {
      return json({
        success: false,
        message: "Order not found"
      }, 404);
    }

    return json({
      success: true,
      message: "Order status updated"
    });

  } catch (error) {
    return json({
      success: false,
      message: "Could not update order",
      error: error.message
    }, 500);
  }
}

async function verifyOrderPayment(request, env, orderId) {
  if (!(await isAdmin(request, env))) {
    return json({
      success: false,
      message: "Unauthorized"
    }, 401);
  }

  try {
    const data = await request.json();

    if (!["Accept", "Decline"].includes(data.action)) {
      return json({
        success: false,
        message: "Invalid payment action"
      }, 400);
    }

    const paymentStatus =
      data.action === "Accept" ? "Verified" : "Declined";

    const orderStatus =
      data.action === "Accept"
        ? "Confirmed"
        : "Pending Payment Verification";

    await env.DB.prepare(`
      UPDATE payments SET status = ?
      WHERE order_id = ?
    `).bind(paymentStatus, orderId).run();

    await env.DB.prepare(`
      UPDATE orders
      SET payment_status = ?, status = ?
      WHERE id = ?
    `).bind(paymentStatus, orderStatus, orderId).run();

    return json({
      success: true,
      message: `Payment ${paymentStatus.toLowerCase()}`
    });

  } catch (error) {
    return json({
      success: false,
      message: "Could not verify payment",
      error: error.message
    }, 500);
  }
}

async function ensureOrderColumns(env) {
  const columns = await env.DB.prepare(
    "PRAGMA table_info(orders)"
  ).all();

  const existing = new Set(
    (columns.results || []).map(column => column.name)
  );

  const required = {
    delivery_area: "TEXT DEFAULT ''",
    payment_status: "TEXT DEFAULT 'Pending Verification'",
    status: "TEXT DEFAULT 'Pending Payment'",
    created_at: "TEXT DEFAULT CURRENT_TIMESTAMP",
    weight_kg: "REAL DEFAULT 1",
    payment_method: "TEXT DEFAULT ''",
    sender_number: "TEXT DEFAULT ''",
    transaction_id: "TEXT DEFAULT ''",
    total_amount: "REAL DEFAULT 0",
    delivery_charge: "REAL DEFAULT 0"
  };

  for (const [name, definition] of Object.entries(required)) {
    if (!existing.has(name)) {
      await env.DB.prepare(
        `ALTER TABLE orders ADD COLUMN ${name} ${definition}`
      ).run();
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": url.origin,
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (path === "/api/health") {
      return json({
        success: true,
        message: "20's Store API is running",
        status: "online"
      });
    }

    // Public product list
    if (path === "/api/products" && method === "GET") {
      try {
        await ensureProductsTable(env);

        const result = await env.DB.prepare(
          "SELECT * FROM products ORDER BY created_at DESC"
        ).all();

        return json({
          success: true,
          products: result.results || []
        });
      } catch (error) {
        return json({
          success: false,
          message: "Could not load products"
        }, 500);
      }
    }

    // Admin login
    if (path === "/api/admin/login" && method === "POST") {
      try {
        if (!env.ADMIN_PASSWORD) {
          return json({
            success: false,
            message: "Admin password is not configured"
          }, 500);
        }

        const data = await request.json();

        if (data.password !== env.ADMIN_PASSWORD) {
          return json({
            success: false,
            message: "Incorrect password"
          }, 401);
        }

        const expiry = Date.now() + 7 * 24 * 60 * 60 * 1000;

        const payload = btoa(String(expiry))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, "");

        const signature = await sign(
          payload,
          env.ADMIN_PASSWORD
        );

        return json({
          success: true,
          message: "Login successful"
        }, 200, {
          "Set-Cookie":
            `20s_admin=${payload}.${signature}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`
        });
      } catch {
        return json({
          success: false,
          message: "Login failed"
        }, 400);
      }
    }

    // Admin logout
    if (path === "/api/admin/logout" && method === "POST") {
      return json({
        success: true,
        message: "Logged out"
      }, 200, {
        "Set-Cookie":
          "20s_admin=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"
      });
    }

    // Check admin login
    if (path === "/api/admin/me" && method === "GET") {
      const valid = await isAdmin(request, env);

      return json({
        success: valid
      }, valid ? 200 : 401);
    }

    // Admin product management
    if (path.startsWith("/api/admin/products")) {
      if (!(await isAdmin(request, env))) {
        return json({
          success: false,
          message: "Unauthorized"
        }, 401);
      }

      try {
        await ensureProductsTable(env);

        if (path === "/api/admin/products" && method === "GET") {
          const result = await env.DB.prepare(
            "SELECT * FROM products ORDER BY created_at DESC"
          ).all();

          return json({
            success: true,
            products: result.results || []
          });
        }

        if (path === "/api/admin/products" && method === "POST") {
          const data = await request.json();

          if (!data.name || data.price === undefined) {
            return json({
              success: false,
              message: "Product name and price are required"
            }, 400);
          }

          const id = crypto.randomUUID();

          await env.DB.prepare(`
            INSERT INTO products (
              id, name, price, image, category,
              collection, description, sizes, stock
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            id,
            String(data.name),
            Number(data.price),
            String(data.image || ""),
            String(data.category || "Shirts"),
            String(data.collection || "THE ESSENTIALS"),
            String(data.description || ""),
            String(data.sizes || "S,M,L,XL"),
            Number(data.stock || 0)
          ).run();

          return json({
            success: true,
            message: "Product added",
            id
          }, 201);
        }

        if (path.startsWith("/api/admin/products/")) {
          const id = decodeURIComponent(
            path.substring("/api/admin/products/".length)
          );

          if (method === "PUT") {
            const data = await request.json();

            await env.DB.prepare(`
              UPDATE products SET
                name = ?, price = ?, image = ?, category = ?,
                collection = ?, description = ?, sizes = ?, stock = ?
              WHERE id = ?
            `).bind(
              String(data.name || ""),
              Number(data.price || 0),
              String(data.image || ""),
              String(data.category || "Shirts"),
              String(data.collection || "THE ESSENTIALS"),
              String(data.description || ""),
              String(data.sizes || "S,M,L,XL"),
              Number(data.stock || 0),
              id
            ).run();

            return json({
              success: true,
              message: "Product updated"
            });
          }

          if (method === "DELETE") {
            await env.DB.prepare(
              "DELETE FROM products WHERE id = ?"
            ).bind(id).run();

            return json({
              success: true,
              message: "Product deleted"
            });
          }
        }

        return json({
          success: false,
          message: "Product route not found"
        }, 404);

      } catch (error) {
        return json({
          success: false,
          message: "Product operation failed",
          error: error.message
        }, 500);
      }
    }

    // Order creation
    if (path === "/api/orders" && method === "POST") {
      await ensureOrderTables(env);
      await ensureOrderColumns(env);
      return createOrder(request, env);
    }

    // Customer order tracking
    if (path === "/api/orders/track" && method === "GET") {
      await ensureOrderTables(env);
      await ensureOrderColumns(env);
      return trackOrder(request, env);
    }

    // Admin order list
    if (path === "/api/admin/orders" && method === "GET") {
      await ensureOrderTables(env);
      await ensureOrderColumns(env);
      return getAdminOrders(request, env);
    }

    // Admin order status and payment actions
    if (path.startsWith("/api/admin/orders/")) {
      const remainder = path.substring(
        "/api/admin/orders/".length
      );

      const parts = remainder.split("/");
      const orderId = decodeURIComponent(parts[0] || "");
      const action = parts[1] || "";

      if (!orderId) {
        return json({
          success: false,
          message: "Order ID required"
        }, 400);
      }

      await ensureOrderTables(env);
      await ensureOrderColumns(env);

      if (action === "status" && method === "PUT") {
        return updateOrderStatus(request, env, orderId);
      }

      if (action === "payment" && method === "PUT") {
        return verifyOrderPayment(request, env, orderId);
      }
    }

    if (path.startsWith("/api/")) {
      return json({
        success: false,
        message: "API route not found"
      }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
