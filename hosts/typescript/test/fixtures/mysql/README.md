Captured from MySQL 8.4.13 (mysqld, Unix socket, classic EOF framing) on worker-7. Each
*.bin file is the raw response stream to one command, starting at sequence 1. The proxy's
capability policy clears DEPRECATE_EOF, so the server sends the classic EOF packets.

long-row-prefix.bin is the first 16 payload bytes of the 16 MiB row from
SELECT REPEAT('a', 16777216): a 0xFE length prefix followed by 0x01000000. It exists so the
0xFE-is-only-a-terminator-when-shorter-than-9-bytes rule is tested against the server's own
encoding without committing a 16 MiB file.
cursor-execute.bin, cursor-fetch.bin and cursor-fetch-last.bin are the replies to a
COM_STMT_EXECUTE of SELECT id, name FROM items ORDER BY id with CURSOR_TYPE_READ_ONLY (columns
and one CURSOR_EXISTS EOF, no rows) and to two COM_STMT_FETCH commands over a three-row table:
two rows with CURSOR_EXISTS, then one row with LAST_ROW_SENT.
