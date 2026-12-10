#include "CTearHostStdio.h"
#include <stdio.h>

void tear_host_line_buffer_stdout(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
}
