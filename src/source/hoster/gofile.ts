import { axiosGet } from "../../utils/axios.js";
import { GOFILE_API_ORIGIN } from "../../utils/constant.js";

interface GofileContent {}

export async function getGofileContent(gofileId: string) {
  const contentUrl = `${GOFILE_API_ORIGIN}/contents/${gofileId}?page=1&pageSize=10&sortField=name&sortDirection=1`;
  return await axiosGet<GofileContent>(contentUrl);
}
