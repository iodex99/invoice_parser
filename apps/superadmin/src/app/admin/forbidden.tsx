import Link from "next/link";

/** Rendered inside the admin layout (HTTP 403) when a page calls requirePageAdmin() for a permission the role lacks. */
export default function AdminForbidden() {
  return (
    <div className="card">
      <h1>Not available for your role</h1>
      <p>
        Your admin role does not include access to this page (HTTP 403). Nothing was changed. If you need it, ask a
        superadmin to change your role.
      </p>
      <p>
        <Link href="/admin">Back to the dashboard</Link>
      </p>
    </div>
  );
}
