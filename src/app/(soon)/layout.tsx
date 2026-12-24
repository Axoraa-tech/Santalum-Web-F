import type { ReactNode } from "react";

/**
 * Coming-soon pages. The "Enter the Maison" switch (components/EnterToggle) is hidden while the
 * coming-soon link is public; add <EnterToggle /> back here to show it again.
 */
export default function SoonLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
