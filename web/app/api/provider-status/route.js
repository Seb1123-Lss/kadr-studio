import { denied, localRequest } from "../../../lib/local";

export async function POST(request) {
  if (!localRequest(request)) return denied();
  return Response.json({error: "Studio korzysta wyłącznie z bezpłatnych generatorów lokalnych."}, {status: 403});
}
