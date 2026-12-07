import { BrandMark } from "@/components/BrandMark";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  return (
    <div className="signin">
      <main>
        <div className="brand">
          <BrandMark size={40} />
          <span>
            <strong>Off Manual</strong>
            <small>Invoice Parser control plane</small>
          </span>
        </div>
        <div className="card">
          <h1>Sign in</h1>
          <p className="muted">Staff only. All actions are audited.</p>
          <LoginForm />
        </div>
        <p className="foot">Firms&apos; documents never reach this console. It manages plans, payments, licences and releases.</p>
      </main>
    </div>
  );
}
