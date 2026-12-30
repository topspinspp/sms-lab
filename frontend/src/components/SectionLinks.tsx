/** Jump within a long form without remounting fields or changing the workspace hash. */
export function SectionLinks({ label, items }: {
  label: string;
  items: Array<[string, string] | false>;
}) {
  return (
    <div role="group" aria-label={label} className="section-links">
      {items.map(item => item && (
        <button type="button" key={item[0]} aria-controls={item[0]} onClick={() => {
          const target = document.getElementById(item[0]);
          target?.focus({ preventScroll: true });
          target?.scrollIntoView({ block: 'start' });
        }}>{item[1]}</button>
      ))}
    </div>
  );
}
