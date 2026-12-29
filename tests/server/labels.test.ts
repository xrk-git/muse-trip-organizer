import { describe, expect, test } from "bun:test";
import { dateLabelFor, mergeAt, retimeLabel, shiftEnd } from "../../server/src/labels";

describe("labels follow the times", () => {
  test("a date-only statement keeps the stored time of day", () => {
    expect(mergeAt("2027-03-10T11:35", "2027-03-11")).toBe("2027-03-11T11:35");
    expect(mergeAt("2027-03-10T11:35", "2027-03-11T13:35")).toBe("2027-03-11T13:35");
    expect(mergeAt(null, "2027-03-11")).toBe("2027-03-11");
  });
  test("an unstated arrival moves with the departure, across midnight too", () => {
    expect(shiftEnd("2027-03-10T11:35", "2027-03-10T13:35", "2027-03-10T16:25")).toBe("2027-03-10T18:25");
    expect(shiftEnd("2027-03-10T21:00", "2027-03-10T23:30", "2027-03-10T23:10")).toBe("2027-03-11T01:40");
    expect(shiftEnd("2027-03-10", "2027-03-12", "2027-03-13T12:00")).toBe("2027-03-15T12:00");
  });
  test("a label gets the new time, date and weekday", () => {
    expect(retimeLabel("11:35 芝加哥 ORD · Terminal E", "2027-03-10T11:35", "2027-03-10T13:35")).toBe("13:35 芝加哥 ORD · Terminal E");
    expect(retimeLabel("入住 3月10日 16:00 起", "2027-03-10T16:00", "2027-03-11T16:00")).toBe("入住 3月11日 16:00 起");
    expect(retimeLabel("3月10日 周三", "2027-03-10", "2027-03-12")).toBe("3月12日 周五");
    expect(retimeLabel("到达蒙特利尔", "2027-03-10T16:25", "2027-03-10T18:25")).toBe("到达蒙特利尔");
  });
  test("the date line shows a stay's range and nights, otherwise the day", () => {
    expect(dateLabelFor("hotel", "2027-03-10T16:00", "2027-03-13T12:00")).toBe("3月10日 – 3月13日 · 3 晚");
    expect(dateLabelFor("flight", "2027-03-10T11:35", "2027-03-10T16:25")).toBe("3月10日 周三");
    expect(dateLabelFor("hotel", "2027-03-10T16:00", null)).toBe("3月10日 周三");
  });
});
