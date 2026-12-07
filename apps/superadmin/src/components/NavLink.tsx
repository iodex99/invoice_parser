"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { isActive } from "@/lib/nav";

export function NavLink({ href, children }: { href: string; children: ReactNode }) {
  const active = isActive(usePathname() ?? "", href);
  return (
    <Link href={href} className={active ? "active" : undefined} aria-current={active ? "page" : undefined}>
      {children}
    </Link>
  );
}
