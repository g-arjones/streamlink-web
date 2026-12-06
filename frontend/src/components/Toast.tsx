import "../styles/primitives.css";
import { X } from "lucide-react";

export interface ToastItem {
  id: string;
  message: string;
  tone?: "info" | "error" | "success";
}

export interface ToastContainerProps {
  toasts: readonly ToastItem[];
  onDismiss: (id: string) => void;
}

/**
 * Lightweight non-blocking Cinema toast stack for transient status and error feedback.
 */
export function ToastContainer({ toasts, onDismiss }: ToastContainerProps) {
  if (toasts.length === 0) {
    return null;
  }

  return (
    <div className="cinema-toast-stack" aria-label="Notifications">
      {toasts.map((toast) => {
        const tone = toast.tone ?? "info";
        const isError = tone === "error";
        return (
          <div
            key={toast.id}
            role={isError ? "alert" : "status"}
            aria-live={isError ? "assertive" : "polite"}
            className={`cinema-toast cinema-toast--${tone}`}
          >
            <span className="cinema-toast__message">{toast.message}</span>
            <button
              type="button"
              aria-label="Dismiss notification"
              className="cinema-toast__dismiss cinema-focusable"
              onClick={() => onDismiss(toast.id)}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
