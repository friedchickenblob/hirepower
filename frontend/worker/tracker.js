import { authenticate } from "./auth.js";
import { detail, fieldErrors, json, noContent, notFound, now, readJson } from "./http.js";
import { extractResumeText } from "./resumeText.js";

const MASTER_RESUME_CONTENT =
    "YOUR NAME\nEmail · Phone · Portfolio\n\nABOUT ME\nWrite a short introduction about your interests and experience.\n\nEXPERIENCE\nRole · Company · Dates\n• Describe your contribution and its impact.\n\nEDUCATION\nDegree · University · Graduation year\n\nSKILLS\nAdd your relevant skills.";
const MAX_RESUME_BYTES = 10 * 1024 * 1024;
const APPLICATION_STATUSES = ["Applied", "Interview", "Offer", "Rejection"];

// Field validators. Each returns the value to store or throws a message string.
const text = (maxLength) => (value) => {
    const result = String(value ?? "").trim();
    if (!result) throw "This field may not be blank.";
    if (maxLength && result.length > maxLength) throw `Ensure this field has no more than ${maxLength} characters.`;
    return result;
};
const date = (value) => {
    const result = String(value ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(result) || Number.isNaN(Date.parse(result))) {
        throw "Date has wrong format. Use one of these formats instead: YYYY-MM-DD.";
    }
    return result;
};
const nullable = (validate) => (value) => (value === null || value === "" ? null : validate(value));
const positiveInt = (value) => {
    const result = Number(value);
    if (!Number.isInteger(result) || result < 0) throw "A valid integer is required.";
    return result;
};
const jsonObject = (value) => {
    if (value === null || typeof value !== "object") throw "Value must be valid JSON.";
    return JSON.stringify(value);
};
const choice = (options) => (value) => {
    if (!options.includes(value)) throw `"${value}" is not a valid choice.`;
    return value;
};
const bool = (value) => (value === true || value === "true" || value === 1 ? 1 : 0);

// Each resource maps API field names to columns, validators and defaults.
const resources = {
    applications: {
        table: "applications",
        order: "date DESC, created_at DESC",
        fields: {
            company: { column: "company", validate: text(100), required: true },
            position: { column: "position", validate: text(150), required: true },
            date: { column: "date", validate: date, required: true },
            status: { column: "status", validate: choice(APPLICATION_STATUSES), default: "Applied" },
            followUp: { column: "follow_up", validate: nullable(date), default: null },
            sourceJobId: { column: "source_job_id", validate: nullable(positiveInt), default: null },
            jobPayload: { column: "job_payload", validate: jsonObject, default: "{}", json: true },
        },
        timestamps: ["created_at", "updated_at"],
    },
    "saved-jobs": {
        table: "saved_jobs",
        order: "created_at DESC",
        fields: {
            jobId: { column: "job_id", validate: positiveInt, required: true },
            jobPayload: { column: "job_payload", validate: jsonObject, default: "{}", json: true },
        },
        extra: (row) => ({ created_at: row.created_at }),
        timestamps: ["created_at"],
    },
    resumes: {
        table: "text_resumes",
        order: "master DESC, name ASC",
        fields: {
            name: { column: "name", validate: text(120), required: true },
            content: { column: "content", validate: text(), required: true },
            master: { column: "master", validate: bool, default: 0, bool: true },
        },
        extra: (row) => ({ updated_at: row.updated_at }),
        timestamps: ["created_at", "updated_at"],
    },
    communications: {
        table: "communications",
        order: "date DESC, created_at DESC",
        fields: {
            company: { column: "company", validate: text(100), required: true },
            type: { column: "type", validate: text(60), required: true },
            date: { column: "date", validate: date, required: true },
            notes: { column: "notes", validate: text(), required: true },
        },
        timestamps: ["created_at"],
    },
};

function serialize(resource, row) {
    const result = { id: row.id };
    for (const [name, field] of Object.entries(resource.fields)) {
        let value = row[field.column];
        if (field.json) value = JSON.parse(value || "{}");
        if (field.bool) value = Boolean(value);
        result[name] = value;
    }
    return { ...result, ...(resource.extra ? resource.extra(row) : {}) };
}

// Validates the request body into {column: value}. Partial updates skip missing fields.
function validate(resource, data, partial) {
    const values = {};
    const errors = {};
    for (const [name, field] of Object.entries(resource.fields)) {
        if (!(name in data)) {
            if (!partial && field.required) errors[name] = "This field is required.";
            else if (!partial && "default" in field) values[field.column] = field.default;
            continue;
        }
        try {
            values[field.column] = field.validate(data[name]);
        } catch (message) {
            errors[name] = typeof message === "string" ? message : "Invalid value.";
        }
    }
    if (Object.keys(errors).length) throw fieldErrors(errors);
    return values;
}

async function getRow(env, resource, user, id) {
    const row = await env.DB.prepare(`SELECT * FROM ${resource.table} WHERE id = ? AND user_id = ?`).bind(id, user.id).first();
    if (!row) throw notFound();
    return row;
}

async function assertSingleMaster(env, user, values, excludeId = 0) {
    if (!values.master) return;
    const other = await env.DB.prepare("SELECT id FROM text_resumes WHERE user_id = ? AND master = 1 AND id != ?")
        .bind(user.id, excludeId)
        .first();
    if (other) throw fieldErrors({ master: "Only one main resume is allowed." });
}

async function ensureMasterResume(env, user) {
    const master = await env.DB.prepare("SELECT id FROM text_resumes WHERE user_id = ? AND master = 1").bind(user.id).first();
    if (master) return;
    const timestamp = now();
    await env.DB.prepare(
        "INSERT INTO text_resumes (user_id, name, content, master, created_at, updated_at) VALUES (?, 'My main resume', ?, 1, ?, ?)",
    )
        .bind(user.id, MASTER_RESUME_CONTENT, timestamp, timestamp)
        .run();
}

async function list(env, name, resource, user) {
    if (name === "resumes") await ensureMasterResume(env, user);
    const { results } = await env.DB.prepare(`SELECT * FROM ${resource.table} WHERE user_id = ? ORDER BY ${resource.order}`).bind(user.id).all();
    return json(results.map((row) => serialize(resource, row)));
}

async function create(request, env, name, resource, user) {
    const values = validate(resource, await readJson(request), false);
    const timestamp = now();
    for (const column of resource.timestamps) values[column] = timestamp;

    if (name === "resumes") await assertSingleMaster(env, user, values);
    if (name === "saved-jobs") {
        // Saving a job twice updates the stored payload instead of failing.
        const row = await env.DB.prepare(
            `INSERT INTO saved_jobs (user_id, job_id, job_payload, created_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, job_id) DO UPDATE SET job_payload = excluded.job_payload RETURNING *`,
        )
            .bind(user.id, values.job_id, values.job_payload, timestamp)
            .first();
        return json(serialize(resource, row), 201);
    }

    const columns = ["user_id", ...Object.keys(values)];
    const row = await env.DB.prepare(
        `INSERT INTO ${resource.table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) RETURNING *`,
    )
        .bind(user.id, ...Object.values(values))
        .first();
    return json(serialize(resource, row), 201);
}

async function update(request, env, name, resource, user, id, partial) {
    await getRow(env, resource, user, id);
    const values = validate(resource, await readJson(request), partial);
    if (name === "resumes") await assertSingleMaster(env, user, values, id);
    if (resource.timestamps.includes("updated_at")) values.updated_at = now();
    if (!Object.keys(values).length) return json(serialize(resource, await getRow(env, resource, user, id)));

    const assignments = Object.keys(values).map((column) => `${column} = ?`);
    const row = await env.DB.prepare(`UPDATE ${resource.table} SET ${assignments.join(", ")} WHERE id = ? AND user_id = ? RETURNING *`)
        .bind(...Object.values(values), id, user.id)
        .first();
    return json(serialize(resource, row));
}

async function destroy(env, name, resource, user, id) {
    const row = await getRow(env, resource, user, id);
    // The main resume can't be deleted; Django silently kept it too.
    if (name === "resumes" && row.master) return noContent();
    await env.DB.prepare(`DELETE FROM ${resource.table} WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
    return noContent();
}

// --- Resume documents: files live in R2, metadata in D1. ---

function serializeDocument(row, origin, extractedText = "") {
    return {
        id: row.id,
        name: row.name,
        extension: row.extension,
        size: row.size,
        content_type: row.content_type,
        addedAt: row.created_at,
        downloadUrl: `${origin}/api/resume-documents/${row.id}/download/`,
        extractedText,
    };
}

async function uploadDocument(request, env, user, origin) {
    let form;
    try {
        form = await request.formData();
    } catch {
        throw fieldErrors({ file: "No file was submitted." });
    }
    const file = form.get("file");
    if (!file || typeof file === "string") throw fieldErrors({ file: "No file was submitted." });

    const extension = file.name.includes(".") ? file.name.split(".").pop().toLowerCase() : "";
    if (!["pdf", "docx"].includes(extension)) throw fieldErrors({ file: "Choose a PDF or DOCX resume." });
    if (file.size === 0) throw fieldErrors({ file: "That file is empty. Choose another resume." });
    if (file.size > MAX_RESUME_BYTES) throw fieldErrors({ file: "That file is too large. The limit is 10 MB." });

    const bytes = new Uint8Array(await file.arrayBuffer());
    const header = new TextDecoder().decode(bytes.slice(0, 5));
    if (extension === "pdf" && header !== "%PDF-") throw fieldErrors({ file: "That file does not appear to be a PDF." });
    if (extension === "docx" && !header.startsWith("PK")) {
        throw fieldErrors({ file: "That file does not appear to be a DOCX document." });
    }

    const key = `resume_uploads/${user.id}/${crypto.randomUUID()}.${extension}`;
    const contentType = file.type || "";
    await env.RESUMES.put(key, bytes, { httpMetadata: { contentType: contentType || "application/octet-stream" } });
    // pdf.js may detach the buffer it reads, so give it a copy.
    const extractedText = await extractResumeText(bytes.slice(), extension);
    const row = await env.DB.prepare(
        `INSERT INTO resume_documents (user_id, file_key, name, extension, size, content_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
        .bind(user.id, key, file.name.slice(0, 255), extension, file.size, contentType.slice(0, 120), now())
        .first();
    return json(serializeDocument(row, origin, extractedText), 201);
}

async function getDocument(env, user, id) {
    const row = await env.DB.prepare("SELECT * FROM resume_documents WHERE id = ? AND user_id = ?").bind(id, user.id).first();
    if (!row) throw notFound();
    return row;
}

async function downloadDocument(env, user, id) {
    const row = await getDocument(env, user, id);
    const object = await env.RESUMES.get(row.file_key);
    if (!object) throw notFound();
    const fallbackName = row.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return new Response(object.body, {
        headers: {
            "Content-Type": row.content_type || "application/octet-stream",
            "Content-Length": String(object.size),
            "Content-Disposition": `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
        },
    });
}

async function handleDocuments(request, env, user, id, action, origin) {
    const method = request.method;
    if (action === "download" && id && method === "GET") return downloadDocument(env, user, id);
    if (action) throw notFound();
    if (!id && method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM resume_documents WHERE user_id = ? ORDER BY created_at DESC").bind(user.id).all();
        return json(results.map((row) => serializeDocument(row, origin)));
    }
    if (!id && method === "POST") return uploadDocument(request, env, user, origin);
    if (id && method === "GET") return json(serializeDocument(await getDocument(env, user, id), origin));
    if (id && method === "DELETE") {
        const row = await getDocument(env, user, id);
        await env.DB.prepare("DELETE FROM resume_documents WHERE id = ?").bind(row.id).run();
        await env.RESUMES.delete(row.file_key);
        return noContent();
    }
    throw detail(405, `Method "${method}" not allowed.`);
}

// Routes /api/<name>/[<id>/][<action>/] for the tracker resources.
export async function handleTracker(request, env, segments, origin) {
    const [name, rawId, action] = segments;
    if (name !== "resume-documents" && !resources[name]) throw notFound();
    const user = await authenticate(request, env);

    if (name === "saved-jobs" && rawId === "by-job") {
        if (request.method !== "DELETE") throw detail(405, `Method "${request.method}" not allowed.`);
        const result = await env.DB.prepare("DELETE FROM saved_jobs WHERE user_id = ? AND job_id = ?").bind(user.id, Number(action)).run();
        return json({ deleted: result.meta.changes });
    }

    let id = null;
    if (rawId !== undefined) {
        if (!/^\d+$/.test(rawId)) throw notFound();
        id = Number(rawId);
    }
    if (name === "resume-documents") return handleDocuments(request, env, user, id, action, origin);
    if (action) throw notFound();

    const resource = resources[name];
    const method = request.method;
    if (!id && method === "GET") return list(env, name, resource, user);
    if (!id && method === "POST") return create(request, env, name, resource, user);
    if (id && method === "GET") return json(serialize(resource, await getRow(env, resource, user, id)));
    if (id && (method === "PATCH" || method === "PUT")) return update(request, env, name, resource, user, id, method === "PATCH");
    if (id && method === "DELETE") return destroy(env, name, resource, user, id);
    throw detail(405, `Method "${method}" not allowed.`);
}
