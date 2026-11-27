import { z } from "zod";

export const CORE = "http://127.0.0.1:7876";
export const jobId = z.string().regex(/^[a-f0-9]{32}$/);
export function localRequest(request, write = true) {
  if (process.env.VERCEL === "1" || process.env.KADR_HOSTED_ENABLED === "1") return false;
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  return ["localhost:7877", "127.0.0.1:7877"].includes(host) &&
    (!origin || origin === "http://" + host) &&
    (!write || request.headers.get("x-kadr-request") === "studio");
}
export function denied() {
  return Response.json({ error: "To polecenie jest dostępne w lokalnym studiu." }, { status: 403 });
}
export function failure(error, status = 400) {
  const message = error instanceof z.ZodError ? "Sprawdź pola formularza." : String(error.message || error);
  return Response.json({ error: message }, { status });
}
export async function coreJSON(path, body) {
  let response;
  try {
    response = await fetch(CORE + path, {
      method: body ? "POST" : "GET", cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Kadr-Request": "studio" },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000)
    });
  } catch {
    throw new Error("Silnik na porcie 7876 jest niedostępny. Uruchom studio z lokalnym backendem.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Błąd silnika.");
  return result;
}
export function fileURL(id, file) {
  jobId.parse(id);
  return "/media/" + id + "/" + file.split("/").map(encodeURIComponent).join("/");
}
