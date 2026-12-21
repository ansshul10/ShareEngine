export type RouteName =
  | "home"
  | "devices"
  | "history"
  | "lab"
  | "apps"
  | "settings"
  | "join"
  | "help"
  | "how-it-works"
  | "privacy"
  | "terms";

export interface ParsedRoute {
  name: RouteName;
  path: string;
  code?: string;
}

export function parseRoute(pathname: string): ParsedRoute {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/") return { name: "home", path: "/" };
  if (clean === "/devices") return { name: "devices", path: "/devices" };
  if (clean === "/history") return { name: "history", path: "/history" };
  if (clean === "/lab") return { name: "lab", path: "/lab" };
  if (clean === "/apps") return { name: "apps", path: "/apps" };
  if (clean === "/settings") return { name: "settings", path: "/settings" };
  if (clean === "/help") return { name: "help", path: "/help" };
  if (clean === "/how-it-works") return { name: "how-it-works", path: "/how-it-works" };
  if (clean === "/privacy") return { name: "privacy", path: "/privacy" };
  if (clean === "/terms") return { name: "terms", path: "/terms" };
  const joinMatch = clean.match(/^\/j\/(\d{6})$/);
  if (joinMatch && joinMatch[1]) {
    return { name: "join", path: clean, code: joinMatch[1] };
  }
  return { name: "home", path: "/" };
}

export function createRouter(onChange: (route: ParsedRoute) => void) {
  const handlePop = () => onChange(parseRoute(window.location.pathname));
  window.addEventListener("popstate", handlePop);

  return {
    current: () => parseRoute(window.location.pathname),
    navigate(to: string) {
      if (window.location.pathname !== to) {
        window.history.pushState({}, "", to);
      }
      onChange(parseRoute(to));
    },
    destroy() {
      window.removeEventListener("popstate", handlePop);
    },
  };
}

