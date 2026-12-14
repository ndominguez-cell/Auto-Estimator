/**
 * Hand back files an aborted upload batch left in storage.
 *
 * Best-effort by design: this runs while the user is already looking at an
 * error, so a failure here must stay silent rather than replace the message
 * that actually tells them what went wrong. The server refuses to delete
 * anything that has a documents row, so a late-arriving registration cannot
 * lose a real file.
 */
export async function discardUploads(paths: string[]): Promise<void> {
  if (!paths.length) return;
  try {
    await fetch('/api/documents/discard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
  } catch {
    // The files stay until someone clears them; nothing more to do here.
  }
}
