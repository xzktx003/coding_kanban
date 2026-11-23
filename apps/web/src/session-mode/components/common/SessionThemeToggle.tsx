import { Moon, Sun } from "lucide-react";
import { useResolvedSessionTheme } from "../../contexts/ThemeContext";
import { useThemeStore } from "../../stores/settings/useThemeStore";
import { DropdownMenuItem } from "../ui/dropdown-menu";
function useThemeControl() {
  const theme = useThemeStore((s) => s.theme);
  const toggle = useThemeStore((s) => s.toggleTheme);
  const dark = useResolvedSessionTheme(theme) === "dark";
  const label = dark ? "切换为浅色模式" : "切换为深色模式";
  return { dark, label, toggle };
}
export function SessionThemeToggle() {
  const { dark, label, toggle } = useThemeControl();
  return (
    <button
      type="button"
      className="session-top-icon session-theme-toggle"
      aria-label={label}
      title={label}
      onClick={toggle}
    >
      {dark ? (
        <Sun size={17} aria-hidden="true" />
      ) : (
        <Moon size={17} aria-hidden="true" />
      )}
    </button>
  );
}
export function SessionThemeMenuItem() {
  const { dark, label, toggle } = useThemeControl();
  return (
    <DropdownMenuItem onSelect={toggle}>
      {dark ? <Sun size={17} /> : <Moon size={17} />} {label}
    </DropdownMenuItem>
  );
}
