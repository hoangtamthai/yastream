import { axiosGet } from "../../utils/axios.js";
import { GOFILE_API_ORIGIN } from "../../utils/constant.js";

interface GofileContent {}

const GOFILE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export async function getGofileContent(gofileId: string) {
  if (!GOFILE_ID_REGEX.test(gofileId)) return null;
  const contentUrl = `${GOFILE_API_ORIGIN}/contents/${encodeURIComponent(gofileId)}?page=1&pageSize=10&sortField=name&sortDirection=1`;
  return await axiosGet<GofileContent>(contentUrl);
}
