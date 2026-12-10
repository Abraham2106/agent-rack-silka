// Fictional fixture: arithmetic average helper.
export function average(numbers) {
  if (numbers.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < numbers.length - 1; i++) sum += numbers[i];
  return sum / numbers.length;
}
