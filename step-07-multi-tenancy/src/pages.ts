// The two pages a person sees while Claude or ChatGPT connects:
// /login (sign in or create an account) and /consent ("Allow this app?").
//
// Better Auth redirects the browser here with a signed query string (it ends
// in &sig=...). The page must send that signed query back as `oauth_query`
// with its form, so Better Auth knows which sign-in it belongs to and can
// check nobody changed it. Plain HTML and a few lines of script, no framework:
// React arrives with widgets in step 9.

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: light-dark(#f4f6f9, #0f1217); }
  main { width: min(420px, 92vw); background: light-dark(#fff, #171b22); padding: 28px; border-radius: 12px; box-shadow: 0 2px 12px #0002; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  p { color: light-dark(#555, #aaa); margin: 0 0 18px; }
  label { display: block; font-size: 14px; margin: 12px 0 4px; }
  input { width: 100%; box-sizing: border-box; font-size: 16px; padding: 10px; border-radius: 6px; border: 1px solid #8888; }
  button { font-size: 16px; padding: 10px 16px; border-radius: 6px; border: 0; cursor: pointer; margin-top: 18px; }
  .primary { background: #0b4f8a; color: #fff; width: 100%; }
  .row { display: flex; gap: 10px; } .row button { flex: 1; }
  .secondary { background: transparent; color: inherit; border: 1px solid #8888; }
  .link { background: none; color: #0b4f8a; padding: 0; margin-top: 14px; text-decoration: underline; }
  .error { color: #c1121f; min-height: 1.2em; margin-top: 12px; }
  ul { padding-left: 20px; }
`;

// Shared by both pages: keep only the signed OAuth parameters from the
// address bar (the same rule Better Auth's own browser client uses), then
// POST JSON to an auth endpoint and follow the redirect it answers with.
const SCRIPT_HELPERS = `
  function signedQuery() {
    const params = new URLSearchParams(location.search);
    if (!params.has("sig")) return undefined;
    const names = new Set(params.getAll("ba_param"));
    const out = new URLSearchParams();
    for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
    return out.toString();
  }
  async function post(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ ...body, oauth_query: signedQuery() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || "Something went wrong (" + res.status + ").");
    if (data.url) location.href = data.url; // Better Auth says where the flow goes next
    return data;
  }
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head>
<body><main>${body}</main><script>${SCRIPT_HELPERS}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Never cache, and never show these pages inside another site's frame
      // (that would let a page trick someone into clicking "Allow").
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
    },
  });
}

export function loginPage(): Response {
  return page(
    "Sign in to Stockroom sales",
    `<h1 id="title">Sign in</h1>
     <p>to connect Stockroom sales to your AI app.</p>
     <form id="form">
       <div id="nameRow" hidden><label for="name">Your name</label><input id="name" autocomplete="name"></div>
       <label for="email">Email</label><input id="email" type="email" required autocomplete="email">
       <label for="password">Password (at least 10 characters)</label>
       <input id="password" type="password" required minlength="10" autocomplete="current-password">
       <button class="primary" id="submit">Sign in</button>
       <div class="error" id="error" role="alert"></div>
     </form>
     <button class="link" id="toggle" type="button">New here? Create an account</button>
     <button class="secondary" id="sso" type="button" style="width:100%">Sign in with your company (SSO)</button>
     <div class="row">
       <button class="secondary" id="google" type="button">Continue with Google</button>
       <button class="secondary" id="github" type="button">Continue with GitHub</button>
     </div>`,
    `
    let creating = false;
    const $ = (id) => document.getElementById(id);
    $("toggle").addEventListener("click", () => {
      creating = !creating;
      $("title").textContent = creating ? "Create an account" : "Sign in";
      $("submit").textContent = creating ? "Create account" : "Sign in";
      $("toggle").textContent = creating ? "Already have an account? Sign in" : "New here? Create an account";
      $("nameRow").hidden = !creating;
      $("password").autocomplete = creating ? "new-password" : "current-password";
    });
    // SSO: the work email's domain picks the company's identity provider.
    // After the provider signs them in, Better Auth sends the browser back to
    // the same /oauth2/authorize request, now with a session, so the
    // connector's sign-in carries on to the consent page.
    // Google and GitHub: Better Auth returns the provider's sign-in address.
    // After it, the browser comes back to the same authorize request, so the
    // connector sign-in carries on to the Allow step.
    for (const provider of ["google", "github"]) {
      $(provider).addEventListener("click", async () => {
        $("error").textContent = "";
        const res = await fetch("/api/auth/sign-in/social", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ provider, callbackURL: "/api/auth/oauth2/authorize" + location.search }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) { $("error").textContent = data.message || "This sign-in option isn't set up yet."; return; }
        location.href = data.url;
      });
    }
    $("sso").addEventListener("click", async () => {
      $("error").textContent = "";
      const email = $("email").value;
      if (!email) { $("error").textContent = "Enter your work email first."; return; }
      const res = await fetch("/api/auth/sign-in/sso", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email, callbackURL: "/api/auth/oauth2/authorize" + location.search }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) { $("error").textContent = data.message || "Your company hasn't set up SSO here."; return; }
      location.href = data.url;
    });
    $("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("error").textContent = "";
      const email = $("email").value, password = $("password").value;
      try {
        if (creating) await post("/sign-up/email", { email, password, name: $("name").value || email });
        else await post("/sign-in/email", { email, password });
      } catch (err) { $("error").textContent = err.message; }
    });`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access to Stockroom sales",
    `<h1>Allow <span id="client">this app</span>?</h1>
     <p>It will be able to read <b>your company's</b> sales data, as you.</p>
     <ul id="scopes"></ul>
     <p>After you allow, you'll be sent back to <b id="dest">the app</b>. Only allow it if that is the app you are connecting.</p>
     <div class="row">
       <button class="secondary" id="deny" type="button">Deny</button>
       <button class="primary" id="allow" type="button">Allow</button>
     </div>
     <div class="error" id="error" role="alert"></div>`,
    `
    const $ = (id) => document.getElementById(id);
    const q = new URLSearchParams(location.search);
    const labels = { openid: "Know who you are", profile: "See your name", email: "See your email address", offline_access: "Stay connected without asking you to sign in again" };
    for (const s of (q.get("scope") || "").split(" ").filter(Boolean)) {
      const li = document.createElement("li"); li.textContent = labels[s] || s; $("scopes").append(li);
    }
    // Show where the code will be sent. Anyone can register a client and
    // call it "Claude", but they can't make it return to claude.ai: the
    // authorize step already checked redirect_uri against the client's
    // registered addresses, so its host is a name the user can trust.
    try { $("dest").textContent = new URL(q.get("redirect_uri") || "").host || "the app"; } catch {}
    // Show the app's own name from its registration (for CIMD, its metadata document).
    fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(q.get("client_id") || ""), { credentials: "same-origin" })
      .then((r) => r.ok ? r.json() : null).then((c) => { if (c && c.client_name) $("client").textContent = c.client_name; }).catch(() => {});
    const answer = (accept) => post("/oauth2/consent", { accept }).catch((err) => { $("error").textContent = err.message; });
    $("allow").addEventListener("click", () => answer(true));
    $("deny").addEventListener("click", () => answer(false));`,
  );
}

// Shown while connecting to someone who belongs to more than one company.
// The token they are about to get speaks for the company they pick here.
export function chooseCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Which company?</h1>
     <p>This connection will work with one company's data. To switch later, connect again.</p>
     <div id="list"></div>
     <button class="link" id="signout" type="button">Sign in as someone else</button>
     <div class="error" id="error" role="alert"></div>`,
    `
    const $ = (id) => document.getElementById(id);
    const say = (message) => { $("error").textContent = message; };
    async function authPost(path, body) {
      const res = await fetch("/api/auth" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error("Something went wrong (" + res.status + ").");
    }
    async function choose(organizationId) {
      say("");
      try {
        // Better Auth refuses a company the user isn't a member of.
        await authPost("/organization/set-active", { organizationId });
        await post("/oauth2/continue", { postLogin: true });
      } catch (err) { say(err.message); }
    }
    fetch("/api/auth/organization/list", { credentials: "same-origin" })
      .then((r) => r.ok ? r.json() : Promise.reject(new Error("Sign in again, then reconnect.")))
      .then((companies) => {
        for (const company of companies) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "secondary";
          button.style.width = "100%";
          button.textContent = company.name; // textContent: a company name is data, never HTML
          button.addEventListener("click", () => choose(company.id));
          $("list").append(button);
        }
        if (!companies.length) say("You aren't a member of any company. Choose \\"Sign in as someone else\\", then sign in again.");
      })
      .catch((err) => say(err.message));
    $("signout").addEventListener("click", async () => {
      try { await authPost("/sign-out", {}); location.href = "/api/auth/oauth2/authorize" + location.search; }
      catch (err) { say(err.message); }
    });`,
  );
}

// Where someone who was invited accepts. Nothing is emailed, so they are told
// this address by the admin. Better Auth only lists and accepts invitations
// for a signed-in user whose VERIFIED email is the invited one.
export function invitationsPage(): Response {
  return page(
    "Your invitations",
    `<h1>Your invitations</h1>
     <p id="who">Sign in with the account for the address you were invited at.</p>
     <div id="signin" hidden>
       <div class="row">
         <button class="secondary" id="google" type="button">Continue with Google</button>
         <button class="secondary" id="github" type="button">Continue with GitHub</button>
       </div>
     </div>
     <div id="list"></div>
     <button class="link" id="signout" type="button" hidden>Sign in as someone else</button>
     <div class="error" id="error" role="alert"></div>`,
    `
    const $ = (id) => document.getElementById(id);
    const say = (message) => { $("error").textContent = message; };
    async function api(path, body) {
      const res = await fetch("/api/auth" + path, {
        method: body ? "POST" : "GET",
        headers: body ? { "content-type": "application/json" } : {},
        credentials: "same-origin",
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.message) || "Something went wrong (" + res.status + ").");
      return data;
    }
    async function show() {
      say("");
      $("list").textContent = "";
      const session = await api("/get-session");
      $("signin").hidden = Boolean(session);
      $("signout").hidden = !session;
      if (!session) return;
      $("who").textContent = "Signed in as " + session.user.email + ".";
      if (!session.user.emailVerified) return say("This account's email address isn't verified, so it can't accept invitations. Sign in with Google or GitHub.");
      const invitations = await api("/organization/list-user-invitations");
      const open = invitations.filter((i) => new Date(i.expiresAt) > new Date());
      for (const invitation of open) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.style.width = "100%";
        // textContent: a company name is data, never HTML
        button.textContent = "Join " + invitation.organizationName + " as " + invitation.role;
        button.addEventListener("click", async () => {
          try {
            await api("/organization/accept-invitation", { invitationId: invitation.id });
            await show();
            $("who").textContent = "Joined. Connect (or reconnect) the connector and choose that company.";
          } catch (err) { say(err.message); }
        });
        $("list").append(button);
      }
      if (!open.length) say("No open invitations for this address.");
    }
    for (const provider of ["google", "github"]) {
      $(provider).addEventListener("click", async () => {
        try {
          const data = await api("/sign-in/social", { provider, callbackURL: "/invitations" });
          location.href = data.url;
        } catch (err) { say(err.message); }
      });
    }
    $("signout").addEventListener("click", async () => {
      try { await api("/sign-out", {}); location.reload(); } catch (err) { say(err.message); }
    });
    show().catch((err) => say(err.message));`,
  );
}
