import { partLabel, type SlotPart } from "@/lib/course-parts";
import { formatDayLong, formatDayShort } from "@/lib/time";

/**
 * "und Mi, 30. Sep., 18:00–20:00" — die weiteren Kurstage unter der Uhrzeit
 * in den Terminlisten (Buchen, Verschieben durch Kundschaft und Team).
 */
export function FurtherDays({ parts }: { parts: SlotPart[] }) {
  return parts.slice(1).map((part) => (
    <span key={part.day} className="block text-fine font-semibold">
      und {formatDayShort(part.day)}, {part.time}–{part.endTime}
    </span>
  ));
}

/** Alle Tage eines Termins ausgeschrieben, bei Kursen mit "(3. Kurstag)". */
export function CourseDays({ parts, className = "text-slate" }: { parts: SlotPart[]; className?: string }) {
  return (
    <ul className={`nums ${className}`}>
      {parts.map((part, index) => (
        <li key={part.day}>
          {formatDayLong(part.day)}, {part.time}–{part.endTime} Uhr
          {parts.length > 1 && (
            <>
              {" "}
              <span className="whitespace-nowrap">({partLabel(index, parts.length)})</span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
