import { useMemo } from "react";
import { encodeQrSvgGeometry } from "./qr-code";

export function QrCodeSvg({
  value,
  size = 160,
  label,
  className,
}: {
  value: string;
  size?: number;
  label: string;
  className?: string;
}) {
  const geometry = useMemo(() => encodeQrSvgGeometry(value), [value]);
  if (!geometry) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${geometry.size} ${geometry.size}`}
      shapeRendering="crispEdges"
      className={className}
    >
      <rect width={geometry.size} height={geometry.size} fill="#ffffff" />
      <path d={geometry.path} fill="#2b241c" />
    </svg>
  );
}
