import { createContext } from "react";

/**
 * Where the settings categories go while Settings is open: the side panel swaps its library sources for them
 * (two columns instead of three). Null outside the shell, in the drawer and on other routes.
 */
export const SidebarSlotContext = createContext<HTMLElement | null>(null);
