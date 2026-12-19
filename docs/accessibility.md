# Accessibility

What is in place, and what is not yet. There has been no formal audit with assistive technology users.

## In place

- **Text alternative for every chart.** Each chart is an `img` with an `aria-label` made of its title and a
  one-sentence summary computed from the same data (for example "Mean temperature by station: 4 groups by
  station; highest mean of temperature is south at 10.95."). The WebGL canvas is `aria-hidden`; the summary
  carries the meaning.
- **Keyboard layout editing.** Panels are focusable. `Alt` + arrow keys move the focused panel and
  `Alt+Shift` + arrow keys resize it. Every panel also has labelled buttons (Move left, Wider, Edit panel,
  Remove panel) in a toolbar.
- **A keyboard path for every selection.** Anything you can brush or click in a chart can also be written as a
  filter formula, for example `temperature BETWEEN 0 AND 10` or `station IN ('north', 'south')`.
- **Table semantics.** The virtualized table exposes `role="table"`, `aria-rowcount` for the full row count,
  column headers and `aria-sort`.
- **Live status.** Filter changes and row counts are announced through an `aria-live="polite"` filter bar;
  notices use `role="status"`.
- **Labelled controls.** Formula inputs, type pickers in the import review and icon buttons have labels.
- **Visible focus** with a 2 px outline, a dark theme that follows `prefers-color-scheme`, and a layout that
  stacks panels on narrow screens (both checked by the browser tests).
- **Not colour alone.** Selected bars are drawn in the accent colour and the others are dimmed, and every
  active selection is also listed in words as a chip above the dashboard.

## Not yet

- Keyboard focus inside a chart (moving between bars or points with arrow keys).
- A data-table view for each chart.
- A high-contrast theme and a reduced-motion setting.
- An automated audit (axe) in CI and testing with screen readers.
