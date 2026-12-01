// HirePower API on Cloudflare Workers. Replaces the Django backend with D1 (data) and R2 (resume files);
// the built React app is served from static assets for every non-/api path.
import { authRoutes } from "./auth.js";
import { HttpError, detail, json, notFound } from "./http.js";
import { handleTracker } from "./tracker.js";

async function route(request, env, url) {
    const segments = url.pathname.split("/").filter(Boolean).slice(1);
    const [first, second] = segments;

    if (first === "health" && segments.length === 1) return json({ status: "ok" });
    if (first === "auth") {
        const handlers = authRoutes[second];
        if (!handlers || segments.length !== 2) throw notFound();
        const handler = handlers[request.method];
        if (!handler) throw detail(405, `Method "${request.method}" not allowed.`);
        return handler(request, env);
    }
    if (first) return handleTracker(request, env, segments, url.origin);
    throw notFound();
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) {
            return env.ASSETS.fetch(request);
        }
        try {
            const response = await route(request, env, url);
            response.headers.set("Cache-Control", "no-store");
            return response;
        } catch (error) {
            if (error instanceof HttpError) return json(error.body, error.status, { "Cache-Control": "no-store" });
            console.error(error);
            return json({ detail: "Server error." }, 500);
        }
    },
};
