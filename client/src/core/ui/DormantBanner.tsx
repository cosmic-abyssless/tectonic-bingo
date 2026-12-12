import { useAuth } from "../../context/AuthContext";

/**
 * Site-wide, across the top of every page while the site is resting between Bingos (SITE_DORMANT): everything is
 * read-only then, except for Site Admins, who are told they still aren't. Drawn with the app's own tokens, outside any
 * Bingo's theme, so it reads the same on every page.
 */
export function DormantBanner() {
  const { siteDormant, user } = useAuth();
  if (!siteDormant) return null;
  return (
    <div className="bg-background">
      <p role="status" className="border-b border-warn/30 bg-warn/10 px-4 py-1.5 text-center text-xs font-medium text-warn sm:text-sm">
        The site is resting between bingos: everything is read-only until the next one{user?.isAdmin ? " (you can still make changes)" : ""}.
      </p>
    </div>
  );
}
