export const css = `
.alps-session-prompts {
  --sp-fg: var(--dsw-alias-label-primary);
  --sp-muted: var(--dsw-alias-label-secondary);
  --sp-accent: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
  --sp-border: var(--dsw-alias-border-l1);
  --sp-control: var(--dsw-alias-bg-base);
  --sp-hover: color-mix(in srgb, var(--sp-fg) 7%, transparent);
  container: alps-prompts / inline-size;
  width: 100%; min-width: 0; color: var(--sp-fg); font-size: 13px;
  line-height: 1.5; overflow-wrap: anywhere;
}
.alps-session-prompts * { box-sizing: border-box; min-width: 0; }
.alps-session-prompts fieldset { border: 0; padding: 0; margin: 0; }
.alps-session-prompts :is(button,textarea,select) { color: inherit; font: inherit; }
.alps-session-prompts button {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px; cursor: pointer;
  background: transparent; border: none; border-radius: 7px; min-height: 26px; padding: 3px 6px;
}
.alps-session-prompts button:disabled:not(.sp-saved) { opacity: .45; cursor: default; }
.alps-session-prompts button:enabled:hover { background-color: var(--sp-hover); }
.alps-session-prompts :is(button,select):focus-visible { outline: 2px solid var(--sp-accent); outline-offset: -2px; }
.alps-session-prompts .sp-row { display: flex; gap: 4px; align-items: center; flex-wrap: wrap; }
.alps-session-prompts svg { flex: none; }
.alps-session-prompts .sp-end { margin-inline-start: auto; }
.alps-session-prompts .sp-muted { color: var(--sp-muted); }
.alps-session-prompts .sp-link { color: var(--sp-accent); }
.alps-session-prompts .sp-danger { color: var(--dsw-alias-state-error-primary); }
.alps-session-prompts .sp-saved { color: var(--dsw-alias-state-warn-primary); cursor: default; }
.alps-session-prompts .sp-controls { padding-inline: 4px; }
.alps-session-prompts .sp-controls button { font-weight: 400; font-size: 12px; min-height: 26px; padding-inline: 2px; }
.alps-session-prompts .sp-controls .sp-auto { gap: 9px; }
.alps-session-prompts .sp-auto span { display: flex; width: 30px; flex: none; padding: 3px; border-radius: 12px; background: var(--sp-muted); }
.alps-session-prompts .sp-auto span::after { content: ''; width: 11px; height: 11px; border-radius: 50%; background: var(--sp-control); }
.alps-session-prompts .sp-auto[aria-checked=true] span { background: var(--sp-accent); justify-content: flex-end; }
.alps-session-prompts .sp-rule { padding-block: 9px; border-top: 1px solid var(--sp-border); }
.alps-session-prompts .sp-rule:last-child { padding-bottom: 0; }
.alps-session-prompts .sp-tag { display: inline-flex; gap: 3px; align-items: center; font-size: 12px; line-height: 20px; padding-inline: 7px; border-radius: 5px; color: var(--tag); background: color-mix(in srgb,var(--tag) 13%,transparent); }
.alps-session-prompts .sp-system { --tag: color-mix(in srgb, var(--sp-accent) 58%, var(--dsw-alias-state-error-primary)); }
.alps-session-prompts .sp-prefix { --tag: var(--sp-accent); }
.alps-session-prompts .sp-ai { --tag: var(--dsw-alias-state-success-primary, var(--sp-fg)); font-weight: 600; }
.alps-session-prompts .sp-ai svg { width: 12px; height: 12px; }
.alps-session-prompts .sp-actions { display: flex; gap: 2px; }
.alps-session-prompts .sp-actions button { padding-inline: 5px; }
.alps-session-prompts .sp-remove:hover { color: var(--dsw-alias-state-error-primary); }
@media (hover:hover) and (pointer:fine) {
  .alps-session-prompts .sp-rule:not(:hover):not(:focus-within) .sp-actions { opacity: 0; }
}
.alps-session-prompts button.sp-body { display: block; width: 100%; text-align: start; padding: 3px 0; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.65; user-select: text; }
.alps-session-prompts .sp-body[aria-expanded=false] { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.alps-session-prompts.sp-tool .sp-fold { flex: 0 1 auto; max-width: 100%; }
.alps-session-prompts.sp-tool button:not(.sp-fold) { flex: none; }
.alps-session-prompts.sp-tool .sp-row { flex-wrap: nowrap; }
.alps-session-prompts .sp-fold { flex: 1; justify-content: flex-start; padding-inline-start: 0; white-space: nowrap; }
.alps-session-prompts .sp-fold span { color: var(--sp-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.alps-session-prompts .sp-text { white-space: pre-wrap; margin: 4px 0; max-height: 12em; overflow: auto; user-select: text; }
.alps-session-prompts .sp-gap, .alps-session-prompts .sp-choice { margin-top: 9px; }
.alps-session-prompts .sp-choice { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 3px; padding: 3px; border-radius: 9px; background: var(--sp-control); }
.alps-session-prompts .sp-choice button { color: var(--sp-muted); }
.alps-session-prompts .sp-choice button[aria-pressed=true] { background: var(--dsw-alias-bg-layer-2); color: var(--sp-fg); box-shadow: inset 0 0 0 1px var(--sp-border); }
.alps-session-prompts select, .alps-session-prompts .sp-editor {
  flex: 1; max-width: 100%; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--sp-control); padding: 7px;
}
.alps-session-prompts .sp-editor:focus-within { border-color: var(--sp-accent); }
.alps-session-prompts textarea {
  display: block; width: 100%; height: 80px; min-height: 54px; max-height: 40vh;
  padding: 0; outline: 0; border: 0; background: transparent; resize: vertical;
}
.alps-session-prompts textarea::placeholder { color: var(--sp-muted); }
.alps-session-prompts .sp-preview, .alps-session-prompts .sp-editor .sp-link { background: color-mix(in srgb,var(--sp-accent) 12%,transparent); }
.alps-session-prompts .sp-preview { border-radius: 8px; padding: 7px; }
.alps-session-prompts .sp-primary { background: var(--sp-accent); color: var(--sp-control); padding: 5px 14px; }
.alps-session-prompts .sp-primary:enabled:hover { background: color-mix(in srgb,var(--sp-accent) 87%,var(--sp-fg)); }
.alps-session-prompts progress { flex: 1; accent-color: var(--sp-accent); }
@container alps-prompts (max-width: 225px) {
  .alps-session-prompts button { font-size: 12px; padding-inline: 3px; }
  .alps-session-prompts .sp-fold { flex-basis: 100%; white-space: normal; }
  .alps-session-prompts .sp-choice svg { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .alps-session-prompts progress:indeterminate { appearance: none; height: 3px; background: var(--sp-accent); }
  .alps-session-prompts progress::-webkit-progress-bar { background: var(--sp-accent); }
}
`
