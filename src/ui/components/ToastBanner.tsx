interface ToastBannerProps {
  message: string | null;
}

export function ToastBanner({ message }: ToastBannerProps) {
  if (!message) return null;
  return (
    <div
      id="toast"
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed bottom-4 left-1/2 z-[90] max-w-[90%] -translate-x-1/2 rounded-full bg-foreground px-3.5 py-1.5 text-center text-xs font-medium text-background shadow-lg"
    >
      {message}
    </div>
  );
}
