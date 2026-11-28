export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(
    {error:"Automatyczny odbiór zadań z zewnętrznych generatorów jest wyłączony."},
    {status:410, headers:{"Cache-Control":"no-store"}}
  );
}
