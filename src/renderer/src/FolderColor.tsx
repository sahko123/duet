import { FOLDER_COLORS } from "../../shared/helpers";
import type { FolderColorView } from "../../shared/ipc";

/**
 * The tab menu's colours, for every tab in the chat's project folder. "Auto" (shown while automatic
 * colours are on) goes back to the folder's automatic colour; "None" leaves its tabs the account's.
 * A picked colour is ringed; an automatic one has a dashed ring.
 */
export function FolderColorRow(props: { project: string; current?: FolderColorView; auto: boolean; onPick: (color: string | null) => void }) {
  const { current, auto, onPick } = props;
  const picked = current && !current.auto ? current.color : undefined;
  return (
    <div className="folder-colors" role="group" aria-label={`Colour for ${props.project}`}>
      <div className="folder-colors-head">
        <span>Colour for {props.project}</span>
        <span className="muted small-text">Every tab in this folder</span>
      </div>
      <div className="swatches">
        {FOLDER_COLORS.map((c) => (
          <button
            key={c.color}
            className={`swatch ${picked === c.color ? "on" : current?.auto && current.color === c.color ? "auto" : ""}`}
            role="menuitemradio"
            aria-checked={picked === c.color}
            aria-label={c.name}
            title={c.name}
            data-color={c.color}
            style={{ "--swatch": c.color } as React.CSSProperties}
            onClick={() => onPick(c.color)}
          />
        ))}
        {auto && (
          <button className={`swatch-word ${current?.auto ? "on" : ""}`} role="menuitemradio" aria-checked={!!current?.auto} data-color="auto" title="This folder's automatic colour" onClick={() => onPick(null)}>
            Auto
          </button>
        )}
        <button
          className={`swatch-word ${current ? "" : "on"}`}
          role="menuitemradio"
          aria-checked={!current}
          data-color="none"
          title="No colour: the tabs show their account's"
          // While automatic colours are on, "none" is a choice to keep; otherwise it's just no pick.
          onClick={() => onPick(auto ? "none" : null)}
        >
          None
        </button>
      </div>
    </div>
  );
}
