/** Style sheets are embedded as text (`with { type: "text" }`) and inlined into the admin page. */
declare module "*.css" {
  const text: string;
  export default text;
}
