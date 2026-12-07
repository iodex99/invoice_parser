"use client";

export default function AdminError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="card">
      <h1>Something went wrong</h1>
      <div className="error">{error.message || "The action failed."}</div>
      <button type="button" onClick={reset}>
        Try again
      </button>
    </div>
  );
}
