# add() returns wrong result for large numbers

## Steps to reproduce

Run this snippet:

```js
function add(a, b) { return a + b; }
console.log(add(1000000, 2000000));
```

## Expected behavior

It should print 3000000.

## Actual behavior

The reporter says it printed something else, but no error was shown.

## Environment

Node v20.11.0 on macOS 14, version 1.0.0
