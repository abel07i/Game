import { useState, useEffect } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { Menu, Sun, Moon } from "lucide-react";
import Sidebar from "./Sidebar";
import { useTheme } from "../contexts/ThemeContext";

const pageTitles = {
  "/": { title: "Dashboard", subtitle: "Overview of platform activity" },
  "/players": { title: "Player Management", subtitle: "Manage and monitor all players" },
  "/referrals": { title: "Referrals", subtitle: "Lifetime referral commissions & network" },
  "/games": { title: "Game Management", subtitle: "Monitor and manage all games" },
  "/transactions": { title: "Transactions", subtitle: "Complete transaction history" },
  "/withdrawals": { title: "Withdrawals", subtitle: "Process player payout requests" },
  "/profit": { title: "Profit & Revenue", subtitle: "Financial performance overview" },
  "/reports": { title: "Reports", subtitle: "Export and analyze platform data" },
  "/settings": { title: "Settings", subtitle: "Configure platform and admin settings" },
};

export default function Layout() {
  const { pathname } = useLocation();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const { theme, toggleTheme } = useTheme();
  const basePath = "/" + pathname.split("/")[1];
  const meta = pageTitles[basePath] || { title: "Admin Panel", subtitle: "" };

  // Close mobile sidebar drawer on route change
  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  return (
    <div className="admin-layout">
      {mobileNavOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}
      <Sidebar isOpen={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
      <div className="main-content">
        <div className="topbar">
          <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
            <button
              type="button"
              className="mobile-menu-btn"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
            >
              <Menu size={20} />
            </button>
            <div style={{ minWidth: 0 }}>
              <div className="topbar-title truncate">{meta.title}</div>
              {meta.subtitle && <div className="topbar-subtitle truncate">{meta.subtitle}</div>}
            </div>
          </div>
          <div className="topbar-right">
            <button
              type="button"
              className="theme-toggle-btn"
              onClick={toggleTheme}
              aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            >
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
              <span className="theme-toggle-label">{theme === "dark" ? "Light" : "Dark"}</span>
            </button>
            <div className="topbar-date" style={{ fontSize: 13, color: "var(--text-muted)" }}>
              {new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}
            </div>
          </div>
        </div>
        <div className="page-content">
          <Outlet />
        </div>
      </div>
    </div>
  );
}
