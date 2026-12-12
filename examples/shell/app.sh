#!/bin/sh
awk 'BEGIN { for (i=0;i<100000;i++) sum += i; print sum }'
