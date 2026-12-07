import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  return (
    <main style={{ maxWidth: 420 }}>
      <h1>Off Manual control plane</h1>
      <div className="card">
        <LoginForm />
      </div>
      <p className="muted">Staff only. All actions are audited.</p>
    </main>
  );
}
