import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test.describe("staging security regression checks", () => {
  test("server-only Supabase credentials are not exposed in public HTML", async ({ request }) => {
    for (const path of ["/", "/login", "/pricing", "/tools/pdf-merge"]) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(200);
      const html = await response.text();
      expect(html, path).not.toMatch(/SUPABASE_SERVICE_ROLE_KEY|service_role|sb_secret_[A-Za-z0-9_-]{12,}/i);
    }
  });

  test("session endpoint fails closed when no session cookie is supplied", async ({ request }) => {
    const response = await request.get("/api/auth/session");
    expect([401, 503]).toContain(response.status());
    const body = await response.json();
    expect(body).toHaveProperty("error");
  });

  test("session endpoint rejects malformed token payloads without issuing cookies", async ({ request }) => {
    const response = await request.post("/api/auth/session", {
      headers: { Origin: "http://127.0.0.1:4173" },
      data: { access_token: "", refresh_token: "" },
    });
    expect([400, 503]).toContain(response.status());
    expect(response.headers()["set-cookie"] || "").not.toMatch(/kk_access_token=|kk_refresh_token=/);
  });


  test("auth session and password mutations reject cross-origin and missing-Origin requests", async ({ request }) => {
    for (const path of ["/api/auth/session", "/api/auth/password"]) {
      const crossOrigin = await request.post(path, {
        headers: { Origin: "https://attacker.example.invalid" },
        data: path.endsWith("/session")
          ? { access_token: "test", refresh_token: "test" }
          : { password: "NotARealPassword123!" },
      });
      expect(crossOrigin.status()).toBe(403);
      expect(await crossOrigin.json()).toMatchObject({ error: "Invalid request origin." });

      const missingOrigin = await request.post(path, {
        data: path.endsWith("/session")
          ? { access_token: "test", refresh_token: "test" }
          : { password: "NotARealPassword123!" },
      });
      expect(missingOrigin.status()).toBe(403);
      expect(await missingOrigin.json()).toMatchObject({ error: "Invalid request origin." });
    }
  });

  test("admin grant mutation rejects a cross-origin request before authentication", async ({ request }) => {
    const response = await request.post("/api/admin/access", {
      headers: { Origin: "https://attacker.example.invalid" },
      data: {
        email: "staging-test@example.invalid",
        access_type: "pro",
        duration: "30",
        reason: "testing",
        note: "Cross-origin security regression test; no write should occur.",
      },
    });
    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ error: "Invalid request origin." });
  });

  test("admin grant mutations reject a missing Origin header", async ({ request }) => {
    const grant = await request.post("/api/admin/access", {
      data: {
        email: "staging-test@example.invalid",
        access_type: "pro",
        duration: "30",
        reason: "testing",
        note: "Missing-Origin CSRF regression test; no write should occur.",
      },
    });
    expect(grant.status()).toBe(403);
    expect(await grant.json()).toMatchObject({ error: "Invalid request origin." });

    const revoke = await request.patch("/api/admin/access", {
      data: { id: "a80a66cc-5f2f-4cfd-a1bf-7c71ec3d73d8" },
    });
    expect(revoke.status()).toBe(403);
    expect(await revoke.json()).toMatchObject({ error: "Invalid request origin." });
  });

  test("admin grant and revoke endpoints remain protected for signed-out requests", async ({ request }) => {
    const list = await request.get("/api/admin/access");
    expect(list.status()).toBe(401);

    const sameOrigin = { Origin: "http://127.0.0.1:4173" };
    const grant = await request.post("/api/admin/access", {
      headers: sameOrigin,
      data: {
        email: "staging-test@example.invalid",
        access_type: "pro",
        duration: "30",
        reason: "testing",
        note: "Unauthenticated regression test; no write should occur.",
      },
    });
    expect(grant.status()).toBe(401);

    const revoke = await request.patch("/api/admin/access", {
      headers: sameOrigin,
      data: { id: "a80a66cc-5f2f-4cfd-a1bf-7c71ec3d73d8" },
    });
    expect(revoke.status()).toBe(401);
  });


  test("support chat rejects cross-origin and missing-Origin mutations before authentication", async ({ request }) => {
    const crossOrigin = await request.post("/api/support", {
      headers: { Origin: "https://attacker.example.invalid" },
      data: { message: "Cross-origin CSRF regression test." },
    });
    expect(crossOrigin.status()).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({ error: "Invalid request origin." });

    const missingOrigin = await request.post("/api/support", {
      data: { message: "Missing-Origin CSRF regression test." },
    });
    expect(missingOrigin.status()).toBe(403);
    expect(await missingOrigin.json()).toMatchObject({ error: "Invalid request origin." });
  });

  test("support chat and admin replies remain protected for signed-out users", async ({ request }) => {
    const userInbox = await request.get("/api/support");
    expect(userInbox.status()).toBe(401);

    const userMessage = await request.post("/api/support", {
      headers: { Origin: "http://127.0.0.1:4173" },
      data: { message: "Unauthenticated support regression test." },
    });
    expect(userMessage.status()).toBe(401);

    const adminInbox = await request.get("/api/admin/support");
    expect(adminInbox.status()).toBe(401);

    const adminReply = await request.post("/api/admin/support", {
      headers: { Origin: "http://127.0.0.1:4173" },
      data: {
        conversation_id: "a80a66cc-5f2f-4cfd-a1bf-7c71ec3d73d8",
        message: "Unauthenticated admin reply regression test.",
      },
    });
    expect(adminReply.status()).toBe(401);
  });

  test("support chat enforces conversation ownership and admin-only replies", async () => {
    const userApi = await readFile(new URL("../src/app/api/support/route.ts", import.meta.url), "utf8");
    const adminApi = await readFile(new URL("../src/app/api/admin/support/route.ts", import.meta.url), "utf8");
    expect(userApi).toContain('user_id=eq.${encodeURIComponent(user.id)}');
    expect(userApi).toContain('user_id=eq.${encodeURIComponent(user.id)}&limit=1');
    expect(userApi).toContain('sender_role: "user"');
    expect(adminApi).toContain("isAuthorizedAdmin(user.email)");
    expect(adminApi).toContain('sender_role: "admin"');
  });

  test("quota API rejects malformed input but allows valid tools during temporary free-Pro mode", async ({ request }) => {
    const malformed = await request.post("/api/tools/usage", {
      data: { action: "check" },
    });
    expect(malformed.status()).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "A valid tool key is required." });

    const metered = await request.post("/api/tools/usage", {
      data: { tool_key: "ai-tool", action: "consume" },
    });
    expect(metered.ok()).toBeTruthy();
    expect(await metered.json()).toMatchObject({ allowed: true, tier: "free_pro_access", limited: false });
  });


  test("admin support and billing mutations reject hostile or missing Origin before authentication", async ({ request }) => {
    for (const path of ["/api/admin/support", "/api/billing/checkout", "/api/billing/verify", "/api/billing/cancel"]) {
      const data = path.endsWith("/checkout") ? { plan_id: "pro-monthly-inr" }
        : path.endsWith("/verify") ? { razorpay_payment_id: "pay_test123", razorpay_subscription_id: "sub_test123", razorpay_signature: "0".repeat(64) }
        : path.endsWith("/cancel") ? { subscription_id: "a80a66cc-5f2f-4cfd-a1bf-7c71ec3d73d8" }
        : { conversation_id: "a80a66cc-5f2f-4cfd-a1bf-7c71ec3d73d8", message: "CSRF test" };
      const hostile = await request.post(path, { headers: { Origin: "https://attacker.example.invalid" }, data });
      expect(hostile.status(), path + " hostile Origin").toBe(403);
      expect(await hostile.json()).toMatchObject({ error: "Invalid request origin." });
      const missing = await request.post(path, { data });
      expect(missing.status(), path + " missing Origin").toBe(403);
      expect(await missing.json()).toMatchObject({ error: "Invalid request origin." });
    }
  });

  test("billing checkout and account routes reject signed-out requests", async ({ request }) => {
    const checkout = await request.post("/api/billing/checkout", {
      headers: { Origin: "http://127.0.0.1:4173" },
      data: { plan_id: "pro-monthly-inr" },
    });
    expect(checkout.status()).toBe(401);

    const verify = await request.post("/api/billing/verify", {
      headers: { Origin: "http://127.0.0.1:4173" },
      data: {
        razorpay_payment_id: "pay_test123",
        razorpay_subscription_id: "sub_test123",
        razorpay_signature: "0".repeat(64),
      },
    });
    expect(verify.status()).toBe(401);

    const subscription = await request.get("/api/billing/subscription");
    expect(subscription.status()).toBe(401);

    const cancel = await request.post("/api/billing/cancel", {
      headers: { Origin: "http://127.0.0.1:4173" },
      data: { subscription_id: "a80a66cc-5f2f-4cfd-a1bf-7c71ec3d73d8" },
    });
    expect(cancel.status()).toBe(401);
  });

  test("billing webhook fails closed without a valid provider signature", async ({ request }) => {
    const response = await request.post("/api/billing/webhook", {
      headers: {
        "x-razorpay-event-id": "staging-security-regression",
      },
      data: { event: "subscription.activated" },
    });
    expect([401, 503]).toContain(response.status());
    expect(response.status()).not.toBe(200);
  });

  test("staging SEO exclusion and ad publisher declaration stay present", async ({ request }) => {
    const robotsResponse = await request.get("/robots.txt");
    expect(robotsResponse.status()).toBe(200);
    expect(await robotsResponse.text()).toContain("Disallow: /");

    const adsResponse = await request.get("/ads.txt");
    expect(adsResponse.status()).toBe(200);
    expect((await adsResponse.text()).trim()).toBe(
      "google.com, pub-6738934686699082, DIRECT, f08c47fec0942fa0",
    );
  });

  test("Item Mapping revalidates identity and clears prior account data on identity changes", async () => {
    const source = await readFile(new URL("../src/app/tools/item-master-matcher/page.tsx", import.meta.url), "utf8");
    expect(source).toContain('window.setInterval(()=>void refreshIdentity(),15000)');
    expect(source).toContain('window.addEventListener("focus",refreshIdentity)');
    expect(source).toContain('window.addEventListener("storage",refreshIdentity)');
    expect(source).toContain('window.addEventListener("kaamkitpro:auth-changed",refreshIdentity)');
    expect(source).toContain('setMaster([]);setMasterStatus');
    expect(source).toContain('setSingle("");setSingleMatches([]);setBulk("");setResults([])');
    expect(source).toContain('activeStorageKey.current!==storageKey');
    expect(source).toContain('db.onversionchange=()=>db.close()');
    expect(source).toContain('guestStorageKey.current??(guestStorageKey.current="guest:"+crypto.randomUUID())');
  });

  test("Item Mapping hides account A master after switching to account B and then guest", async ({ page }) => {
    let activeUserId = "account-a";
    await page.route("**/api/auth/session", async route => {
      if (activeUserId) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ user: { id: activeUserId, email: activeUserId + "@example.invalid" } }),
        });
      } else {
        await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Not signed in." }) });
      }
    });

    await page.goto("/tools/item-master-matcher");
    await page.evaluate(async () => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.open("kaamkitpro-item-master", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("data");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction("data", "readwrite");
          transaction.objectStore("data").put([{
            no: "1", id: "PRIVATE-A-001", name: "PRIVATE ACCOUNT A ITEM",
            category: "", subCategory: "", unit: "", manufacturer: "", generic: "",
          }], "account:account-a");
          transaction.oncomplete = () => { db.close(); resolve(); };
          transaction.onerror = () => { db.close(); reject(transaction.error); };
        };
      });
    });
    await page.reload();
    await expect(page.getByText(/private items loaded for this account/)).toBeVisible();

    await page.getByLabel("Single item name").fill("PRIVATE ACCOUNT A ITEM");
    await page.getByRole("button", { name: "Check item" }).click();
    await expect(page.getByText("PRIVATE ACCOUNT A ITEM")).toBeVisible();
    await page.getByLabel("Bulk item names").fill("ACCOUNT A BULK DATA");
    activeUserId = "account-b";
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText("No private item master saved for this account")).toBeVisible();
    await expect(page.getByLabel("Single item name")).toHaveValue("");
    await expect(page.getByLabel("Bulk item names")).toHaveValue("");
    await expect(page.getByText(/PRIVATE ACCOUNT A ITEM/)).toHaveCount(0);

    activeUserId = null;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText(/Temporary guest workspace/)).toBeVisible();
    await expect(page.getByText(/PRIVATE ACCOUNT A ITEM/)).toHaveCount(0);
  });

  test("temporary free-Pro access remains open while staging Pro checkout is Test Mode guarded", async () => {
    const access = await readFile(new URL("../src/app/api/access/route.ts", import.meta.url), "utf8");
    const usage = await readFile(new URL("../src/app/api/tools/usage/route.ts", import.meta.url), "utf8");
    const pricing = await readFile(new URL("../src/app/pricing/page.tsx", import.meta.url), "utf8");
    const checkout = await readFile(new URL("../src/app/api/billing/checkout/route.ts", import.meta.url), "utf8");
    const client = await readFile(new URL("../src/components/ProSubscriptionCheckout.tsx", import.meta.url), "utf8");
    expect(access).toContain('plan: "free_pro_access"');
    expect(access).toContain("adsEnabled: !isStagingBuild");
    expect(usage).toContain('tier: "free_pro_access"');
    expect(usage).toContain("limited: false");
    expect(pricing).toContain("ProSubscriptionCheckout");
    expect(pricing).toContain("const isStagingBuild");
    expect(pricing).toContain("<ProSubscriptionCheckout staging={isStagingBuild} />");
    expect(pricing).toContain("Checkout on this staging branch is restricted to Razorpay Test Mode.");
    expect(client).toContain("if (!staging)");
    expect(client).toContain("Pro subscriptions are temporarily on hold");
    expect(checkout).toContain('getServerEnv("KAAMKITPRO_PRO_CHECKOUT_ENABLED")');
    expect(checkout).toContain('if (!stagingOnly && proCheckoutEnabled !== "true")');
    expect(checkout).toContain('if (!stagingOnly && mode === "test")');
  });
  test("staging does not load the live AdSense script", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('script[src*="pagead2.googlesyndication.com"]')).toHaveCount(0);
  });

  test("staging pages are noindex and staging sitemap does not publish production URLs", async ({ request }) => {
    const home = await request.get("/");
    expect(home.status()).toBe(200);
    const html = await home.text();
    expect(html).toMatch(/name="robots"[^>]*content="[^"]*noindex/i);

    const sitemap = await request.get("/sitemap.xml");
    expect(sitemap.status()).toBe(200);
    const sitemapBody = await sitemap.text();
    expect(sitemapBody).not.toContain("https://kaamkitpro.com/");
  });

  test("AdSense loader is fail-closed and staging-gated in source", async () => {
    const loader = await readFile(new URL("../src/components/AdSenseLoader.tsx", import.meta.url), "utf8");
    const layout = await readFile(new URL("../src/app/layout.tsx", import.meta.url), "utf8");
    const access = await readFile(new URL("../src/app/api/access/route.ts", import.meta.url), "utf8");
    expect(loader).toContain("data.adsEnabled !== true");
    expect(loader).toContain('consent !== "accepted"');
    expect(loader).toContain("if (!response.ok)");
    expect(layout).toContain('<AdSenseLoader disabled={isStagingBuild} />');
    expect(access).toContain("adsEnabled: !isStagingBuild");
    expect(access).toContain("adsEnabled: false");
  });

  test("public trust and monetization pages remain reachable and listed in the production sitemap source", async ({ request }) => {
    const paths = ["/about", "/contact", "/advertise", "/privacy-policy", "/terms", "/pricing", "/guides"];
    for (const path of paths) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(200);
    }

    const sitemap = await readFile(new URL("../src/app/sitemap.ts", import.meta.url), "utf8");
    for (const path of paths) {
      expect(sitemap, `production sitemap should include ${path}`).toContain(`"${path}"`);
    }

    const privacy = await request.get("/privacy-policy");
    expect(await privacy.text()).toMatch(/Advertising/i);
    const advertise = await request.get("/advertise");
    expect(await advertise.text()).toMatch(/Partnership/i);
  });

});

test("Razorpay subscription verification signs payment ID before subscription ID", async () => {
  const source = await readFile(new URL("../src/app/api/billing/verify/route.ts", import.meta.url), "utf8");
  expect(source).toContain('update(`${paymentId}|${subscriptionId}`)');
  expect(source).not.toContain('update(`${subscriptionId}|${paymentId}`)');
});

test("live subscription cancellation is gated by explicit live-payments authorization", async () => {
  const source = await readFile(new URL("../src/app/api/billing/cancel/route.ts", import.meta.url), "utf8");
  expect(source).toContain('getServerEnv("RAZORPAY_LIVE_PAYMENTS_ENABLED")');
  expect(source).toContain('mode === "live" && livePaymentsEnabled !== "true"');

});

  test("account menu shows the signed-in user's name, email, access and sign-out action", async ({ page }) => {
    await page.route("**/api/access", route => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ isAdmin: false, isPro: false, plan: "free" }),
    }));
    await page.route("**/api/auth/session", async route => {
      if (route.request().method() === "DELETE") {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      } else {
        await route.fulfill({
          status: 200, contentType: "application/json",
          body: JSON.stringify({ user: { id: "staging-user-2", email: "member@example.invalid", full_name: "Test Member" } }),
        });
      }
    });

    await page.goto("/");
    await page.getByRole("button", { name: "Open account menu" }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByText("Test Member", { exact: true })).toBeVisible();
    await expect(menu.getByText("member@example.invalid", { exact: true })).toBeVisible();
    await expect(menu.getByText("Free access", { exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "My account" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  });

test("email signup and password login stay on the approved account flow", async () => {
    const login = await readFile(new URL("../src/app/login/page.tsx", import.meta.url), "utf8");
    const callback = await readFile(new URL("../src/app/auth/callback/page.tsx", import.meta.url), "utf8");
    const setPassword = await readFile(new URL("../src/app/set-password/page.tsx", import.meta.url), "utf8");

    expect(login).toContain('requestJson(`signup?redirect_to=${encodeURIComponent(redirectTo)}`');
    expect(login).toContain('requestJson("token?grant_type=password"');
    expect(login).toContain("Send verification email");
    expect(login).toContain("Already verified? Sign in");
    expect(login).toContain("An account already exists with this email address");
    expect(login).toContain("Forgot / Reset password?");
    expect(login).toContain('requestJson(`recover?redirect_to=${encodeURIComponent(redirectTo)}`');
    expect(callback).toContain('flow === "signup" ? "/set-password" : flow === "reset" ? "/reset-password"');
    expect(setPassword).toContain("/api/auth/password");

    // Keep social sign-in, phone/OTP login, and legacy OTP UI out of the public login page.
    expect(login).not.toMatch(/signInWithOtp|signInWithOAuth|Continue with Google|Sign in with Google|Phone number|Mobile number|Send OTP/i);
  });

  test("email callback validates signup versus recovery links and removes one-time tokens", async () => {
    const callback = await readFile(new URL("../src/app/auth/callback/page.tsx", import.meta.url), "utf8");
    expect(callback).toContain('flow === "signup" ? "signup" : flow === "reset" ? "recovery"');
    expect(callback).toContain("linkType !== expectedType");
    expect(callback).toContain('window.history.replaceState(null, "", "/auth/callback")');
    expect(callback).toContain('flow === "reset" ? "/reset-password"');
  });


test("Razorpay staging checkout is test-key-only and live mode requires explicit server authorization", async () => {
  const checkout = await readFile(new URL("../src/app/api/billing/checkout/route.ts", import.meta.url), "utf8");
  const client = await readFile(new URL("../src/components/ProSubscriptionCheckout.tsx", import.meta.url), "utf8");
  expect(checkout).toContain('stagingOnly && (mode !== "test" || !keyId.startsWith("rzp_test_"))');
  expect(checkout).toContain('if (!stagingOnly && mode === "test")');
  expect(checkout).toContain('livePaymentsEnabled !== "true"');
  expect(checkout).toContain('!keyId.startsWith("rzp_live_")');
  expect(checkout).toContain("mode,");
  expect(client).toContain('checkout.mode === "test" && checkout.key_id.startsWith("rzp_test_")');
  expect(client).toContain('checkout.mode === "live" && checkout.key_id.startsWith("rzp_live_")');
});
