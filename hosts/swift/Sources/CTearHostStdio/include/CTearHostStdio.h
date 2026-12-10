#ifndef C_TEAR_HOST_STDIO_H
#define C_TEAR_HOST_STDIO_H

/// Makes C stdout line-buffered, so output written through it (Swift's print) is flushed at
/// each newline rather than when the buffer fills or the process exits.
void tear_host_line_buffer_stdout(void);

#endif
