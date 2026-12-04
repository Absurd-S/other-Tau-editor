export const localDate = (time: number | Date) => {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
export const dateTime = (value: string) =>
  new Date(value.length === 10 ? `${value}T00:00:00` : value).getTime();
