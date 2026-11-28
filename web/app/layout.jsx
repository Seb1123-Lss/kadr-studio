import { Analytics } from '@vercel/analytics/next';
import "./studio.css";
export const metadata = {title:"Kadr Studio · Pracownia", description:"Lokalna pracownia multimedialna z asystentem, płótnem i montażem."};
export default function Layout({children}) {
  return <html lang="pl"><body>{children}<Analytics /></body></html>;
}
