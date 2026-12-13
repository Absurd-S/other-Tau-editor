import { useId } from "react";

export function SyncSegments<T extends number>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="border-line-2 bg-hover grid auto-cols-auto grid-flow-col rounded-[10px] border p-[3px]"
    >
      {options.map(option => (
        <label
          key={option.value}
          className={`text-tau-micro flex min-h-10 min-w-0 items-center justify-center rounded-[7px] px-1 text-center leading-tight [overflow-wrap:anywhere] transition-colors has-[:disabled]:opacity-50 has-[:focus-visible]:shadow-[var(--tau-focus-ring)] ${
            value === option.value
              ? "bg-surface text-accent-text shadow-card font-semibold"
              : "text-ink-2 font-medium"
          }`}
        >
          <input
            className="sr-only"
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={disabled}
            onChange={() => onChange(option.value)}
          />
          {option.label}
        </label>
      ))}
    </div>
  );
}
