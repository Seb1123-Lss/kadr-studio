import Studio from "./studio";
import HostedStudio from "./hosted-studio";
export const dynamic = "force-dynamic";
export default function Page() {
  return process.env.VERCEL === "1" || process.env.KADR_HOSTED_ENABLED === "1" ? <HostedStudio/> : <Studio/>;
}
