import { SignJWT, createRemoteJWKSet, jwtVerify } from "jose";
import { detail, fieldErrors, json, noContent, now, readJson } from "./http.js";

const ACCESS_TTL_SECONDS = 30 * 60;
const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;
// Workers' WebCrypto caps PBKDF2 at 100k iterations.
const PBKDF2_ITERATIONS = 100000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COMMON_PASSWORDS = new Set([
    "password", "password1", "password123", "12345678", "123456789", "1234567890", "qwerty123",
    "qwertyuiop", "iloveyou", "11111111", "00000000", "abc12345", "letmein1", "welcome1", "admin123",
    "passw0rd", "sunshine", "princess", "football", "baseball", "dragon12", "monkey12", "trustno1",
]);
const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const encoder = new TextEncoder();

function bytesToBase64(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

async function pbkdf2(password, salt, iterations) {
    const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations },
        key,
        256,
    );
    return bytesToBase64(bits);
}

async function hashPassword(password) {
    const salt = bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
    return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt}$${await pbkdf2(password, salt, PBKDF2_ITERATIONS)}`;
}

async function checkPassword(password, stored) {
    const [algorithm, iterations, salt, expected] = (stored || "").split("$");
    if (algorithm !== "pbkdf2_sha256" || !expected) return false;
    const actual = await pbkdf2(password, salt, Number(iterations));
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < actual.length; i += 1) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
}

function passwordProblem(password, email) {
    if (password.length < 8) return "This password is too short. It must contain at least 8 characters.";
    if (/^\d+$/.test(password)) return "This password is entirely numeric.";
    if (COMMON_PASSWORDS.has(password.toLowerCase())) return "This password is too common.";
    const local = email.split("@")[0];
    if (local.length >= 3 && password.toLowerCase().includes(local)) return "The password is too similar to the email address.";
    return null;
}

function secretKey(env) {
    if (!env.JWT_SECRET) throw detail(503, "JWT_SECRET is not configured.");
    return encoder.encode(env.JWT_SECRET);
}

async function signToken(env, user, type, ttl) {
    const jwt = new SignJWT({ token_type: type, user_id: user.id })
        .setProtectedHeader({ alg: "HS256" })
        .setJti(crypto.randomUUID())
        .setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + ttl);
    if (type === "access") {
        jwt.setSubject(String(user.id));
    }
    return jwt.sign(secretKey(env));
}

async function verifyToken(env, token, type) {
    try {
        const { payload } = await jwtVerify(token, secretKey(env), { algorithms: ["HS256"] });
        if (payload.token_type !== type) throw new Error("wrong type");
        return payload;
    } catch (error) {
        if (error.status) throw error;
        throw detail(401, "Token is invalid or expired", { code: "token_not_valid" });
    }
}

export function serializeUser(user) {
    const fullName = `${user.first_name} ${user.last_name}`.trim();
    return {
        id: user.id,
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name,
        name: fullName || user.email.split("@")[0],
        auth_provider: user.auth_provider,
        picture_url: user.picture_url,
    };
}

async function tokenPayload(env, user) {
    return {
        refresh: await signToken(env, user, "refresh", REFRESH_TTL_SECONDS),
        access: await signToken(env, user, "access", ACCESS_TTL_SECONDS),
        user: serializeUser(user),
    };
}

function findUser(env, id) {
    return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
}

export async function authenticate(request, env) {
    const header = request.headers.get("Authorization") || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) throw detail(401, "Authentication credentials were not provided.");
    const payload = await verifyToken(env, match[1], "access");
    const user = await findUser(env, payload.user_id);
    if (!user) throw detail(401, "User not found", { code: "user_not_found" });
    return user;
}

async function register(request, env) {
    const data = await readJson(request);
    const email = String(data.email || "").trim().toLowerCase();
    const password = String(data.password || "");
    const errors = {};
    if (!email) errors.email = "This field is required.";
    else if (!EMAIL_PATTERN.test(email)) errors.email = "Enter a valid email address.";
    if (!password) errors.password = "This field is required.";
    else {
        const problem = passwordProblem(password, email);
        if (problem) errors.password = problem;
    }
    if (Object.keys(errors).length) throw fieldErrors(errors);
    if (await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) {
        throw fieldErrors({ email: "An account with this email already exists." });
    }

    const user = await env.DB.prepare(
        `INSERT INTO users (email, password_hash, first_name, last_name, auth_provider, created_at)
         VALUES (?, ?, ?, ?, 'email', ?) RETURNING *`,
    )
        .bind(email, await hashPassword(password), String(data.first_name || "").slice(0, 150), String(data.last_name || "").slice(0, 150), now())
        .first();
    return json(await tokenPayload(env, user), 201);
}

async function login(request, env) {
    const data = await readJson(request);
    const email = String(data.email || "").trim().toLowerCase();
    const password = String(data.password || "");
    const errors = {};
    if (!email) errors.email = "This field is required.";
    if (!password) errors.password = "This field is required.";
    if (Object.keys(errors).length) throw fieldErrors(errors);

    const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
    if (!user || !(await checkPassword(password, user.password_hash))) {
        throw detail(401, "No active account found with the given credentials");
    }
    return json(await tokenPayload(env, user));
}

async function refresh(request, env) {
    const data = await readJson(request);
    if (!data.refresh) throw fieldErrors({ refresh: "This field is required." });
    const payload = await verifyToken(env, String(data.refresh), "refresh");
    const revoked = await env.DB.prepare("SELECT jti FROM revoked_tokens WHERE jti = ?").bind(payload.jti).first();
    if (revoked) throw detail(401, "Token is blacklisted", { code: "token_not_valid" });
    const user = await findUser(env, payload.user_id);
    if (!user) throw detail(401, "User not found", { code: "user_not_found" });
    return json({ access: await signToken(env, user, "access", ACCESS_TTL_SECONDS) });
}

async function logout(request, env) {
    await authenticate(request, env);
    const data = await readJson(request);
    if (data.refresh) {
        try {
            const payload = await verifyToken(env, String(data.refresh), "refresh");
            await env.DB.prepare("INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)").bind(payload.jti, payload.exp).run();
            await env.DB.prepare("DELETE FROM revoked_tokens WHERE expires_at < ?").bind(Math.floor(Date.now() / 1000)).run();
        } catch {
            // An already-invalid refresh token needs no revoking.
        }
    }
    return noContent();
}

async function me(request, env) {
    return json(serializeUser(await authenticate(request, env)));
}

// Find or create the user for a verified social profile, matching Django's get_or_create.
async function upsertSocialUser(env, provider, profile) {
    const subColumn = provider === "google" ? "google_sub" : "linkedin_sub";
    const existing = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(profile.email).first();
    if (!existing) {
        return env.DB.prepare(
            `INSERT INTO users (email, first_name, last_name, auth_provider, ${subColumn}, picture_url, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
            .bind(profile.email, profile.firstName, profile.lastName, provider, profile.sub || null, profile.picture, now())
            .first();
    }
    return env.DB.prepare(
        `UPDATE users SET ${subColumn} = ?, picture_url = ?, first_name = ?, last_name = ?, auth_provider = ?
         WHERE id = ? RETURNING *`,
    )
        .bind(
            existing[subColumn] || profile.sub || null,
            profile.picture || existing.picture_url,
            existing.first_name || profile.firstName,
            existing.last_name || profile.lastName,
            existing.auth_provider === "email" ? provider : existing.auth_provider,
            existing.id,
        )
        .first();
}

async function google(request, env) {
    const data = await readJson(request);
    if (!data.id_token) throw detail(400, "id_token is required.");
    if (!env.GOOGLE_CLIENT_ID) throw detail(503, "GOOGLE_CLIENT_ID is not configured.");

    let profile;
    try {
        ({ payload: profile } = await jwtVerify(String(data.id_token), googleKeys, {
            issuer: ["https://accounts.google.com", "accounts.google.com"],
            audience: env.GOOGLE_CLIENT_ID,
        }));
    } catch {
        throw detail(400, "Invalid Google token.");
    }
    const email = String(profile.email || "").toLowerCase();
    if (!email || !profile.email_verified) throw detail(400, "Google account email must be verified.");

    const user = await upsertSocialUser(env, "google", {
        email,
        sub: profile.sub,
        firstName: profile.given_name || "",
        lastName: profile.family_name || "",
        picture: profile.picture || "",
    });
    return json(await tokenPayload(env, user));
}

async function linkedin(request, env) {
    const data = await readJson(request);
    if (!data.code || !data.redirect_uri) throw detail(400, "code and redirect_uri are required.");
    if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET) {
        throw detail(503, "LinkedIn OAuth credentials are not configured.");
    }

    const tokenResponse = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "authorization_code",
            code: String(data.code),
            redirect_uri: String(data.redirect_uri),
            client_id: env.LINKEDIN_CLIENT_ID,
            client_secret: env.LINKEDIN_CLIENT_SECRET,
        }),
    });
    if (!tokenResponse.ok) throw detail(400, "LinkedIn token exchange failed.");
    const { access_token: accessToken } = await tokenResponse.json();

    const profileResponse = await fetch("https://api.linkedin.com/v2/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!profileResponse.ok) throw detail(400, "LinkedIn profile lookup failed.");
    const profile = await profileResponse.json();
    const email = String(profile.email || "").toLowerCase();
    if (!email || profile.email_verified === false) throw detail(400, "LinkedIn account email must be verified.");

    let firstName = profile.given_name || "";
    let lastName = profile.family_name || "";
    if (!firstName && !lastName) {
        const [first = "", ...rest] = String(profile.name || "").trim().split(/\s+/);
        firstName = first;
        lastName = rest.join(" ");
    }
    const user = await upsertSocialUser(env, "linkedin", {
        email,
        sub: profile.sub,
        firstName,
        lastName,
        picture: profile.picture || "",
    });
    return json(await tokenPayload(env, user));
}

export const authRoutes = {
    "register": { POST: register },
    "login": { POST: login },
    "refresh": { POST: refresh },
    "logout": { POST: logout },
    "me": { GET: me },
    "google": { POST: google },
    "linkedin": { POST: linkedin },
};
