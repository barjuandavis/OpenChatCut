import { useCallback, useEffect, useState } from 'react';
import {
  chooseExportDestination,
  DEFAULT_EXPORT_DESTINATION,
  restoreExportDestination,
  type ExportDestination,
} from './exportDestination';

export function exportDestinationMatchesFilename(
  destination: ExportDestination,
  selectedFilename: string | undefined,
  suggestedFilename: string | undefined,
): boolean {
  if (destination.type === 'browser-file' || destination.type === 'desktop-file') {
    return selectedFilename === suggestedFilename;
  }
  // A browser folder needs a permission prompt, so it is only used for multi-file exports.
  return destination.type !== 'browser-directory' || suggestedFilename === undefined;
}

interface SelectedDestination {
  destination: ExportDestination;
  filename: string | undefined;
}

export function useExportDestination(suggestedFilename?: string) {
  const [restored, setRestored] = useState<ExportDestination>(DEFAULT_EXPORT_DESTINATION);
  const [selected, setSelected] = useState<SelectedDestination | null>(null);
  const [choosingDestination, setChoosingDestination] = useState(false);

  // Runs again after a selection because the desktop shell remembers the last chosen folder.
  useEffect(() => {
    let active = true;
    void restoreExportDestination().then((destination) => {
      if (active) setRestored(destination);
    }).catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selected]);

  const destinationFor = (filename: string | undefined): ExportDestination => {
    if (selected && exportDestinationMatchesFilename(selected.destination, selected.filename, filename)) {
      return selected.destination;
    }
    return exportDestinationMatchesFilename(restored, undefined, filename) ? restored : DEFAULT_EXPORT_DESTINATION;
  };

  const chooseDestination = useCallback(async () => {
    setChoosingDestination(true);
    try {
      const destination = await chooseExportDestination(suggestedFilename);
      if (destination) setSelected({ destination, filename: suggestedFilename });
      return destination;
    } finally {
      setChoosingDestination(false);
    }
  }, [suggestedFilename]);

  return { chooseDestination, choosingDestination, destination: destinationFor(suggestedFilename), destinationFor };
}
