// Response helpers that match the shapes Django REST Framework returned,
// so the frontend's error handling keeps working unchanged.

export class HttpError extends Error {
    constructor(status, body) {
        super(typeof body?.detail === "string" ? body.detail : "Request failed");
        this.status = status;
        this.body = body;
    }
}

export function json(data, status = 200, headers = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
    });
}

export function noContent() {
    return new Response(null, { status: 204 });
}

export function detail(status, message, extra = {}) {
    return new HttpError(status, { detail: message, ...extra });
}

// DRF-style field errors: {"field": ["message"]}
export function fieldErrors(errors) {
    const body = Object.fromEntries(Object.entries(errors).map(([key, message]) => [key, [message]]));
    return new HttpError(400, body);
}

export const notFound = () => detail(404, "Not found.");

export async function readJson(request) {
    const text = await request.text();
    if (!text) return {};
    try {
        const data = JSON.parse(text);
        if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch {
        // fall through
    }
    throw detail(400, "JSON parse error.");
}

export function now() {
    return new Date().toISOString();
}
