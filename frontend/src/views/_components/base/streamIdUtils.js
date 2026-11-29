export function removeStreamId(str) {
  if (typeof str !== 'string') {
    console.warn('removeStreamId received non-string input:', str);
    return '';
  }
  const regex = /\{ streamId: .+ \}\n\n/;
  return str.replace(regex, '');
}
