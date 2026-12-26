// Whether a voiceover take exists that the project does not have yet. The editor's
// leave guards read it; they live outside the dialog that owns the recording.
let unsaved = false;

export function setUnsavedTake(value: boolean): void { unsaved = value; }
export function hasUnsavedTake(): boolean { return unsaved; }
