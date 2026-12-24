#!/bin/sh
set -eu

digits() {
    printf '%s\n' "$1" | tr -cd '0-9'
}

limit=$(digits '100,000')
awk -v limit="$limit" 'BEGIN { for (i=0;i<limit;i++) sum += i; print sum }'
