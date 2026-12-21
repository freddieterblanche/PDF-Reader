/* jpegopt: lossless JPEG size optimisation for PDF Reader.
   Reads frames [u32 little-endian length][JPEG bytes] on stdin; writes the same framing on stdout.
   Each JPEG's DCT coefficients are copied unchanged and only the Huffman tables are re-optimised,
   so the decoded image is bit-for-bit identical. If anything fails, or the result is not smaller,
   the original bytes are written back. APP0, APP2 (ICC profile) and APP14 (Adobe colour transform)
   markers are kept so colours never change. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <setjmp.h>
#include "jpeglib.h"
#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
#endif
struct err { struct jpeg_error_mgr pub; jmp_buf jb; };
static void on_err(j_common_ptr c) { longjmp(((struct err *)c->err)->jb, 1); }
static void on_msg(j_common_ptr c) { (void)c; }
static int rd(void *b, size_t n) { return fread(b, 1, n, stdin) == n; }
static void wr_frame(const unsigned char *b, unsigned long n) {
  unsigned char h[4] = { n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255 };
  fwrite(h, 1, 4, stdout); if (n) fwrite(b, 1, n, stdout); fflush(stdout);
}
static int optimise(unsigned char *in, unsigned long n, unsigned char **out, unsigned long *on) {
  struct jpeg_decompress_struct d; struct jpeg_compress_struct c; struct err de, ce;
  volatile int dc = 0, cc = 0;
  *out = NULL; *on = 0;
  d.err = jpeg_std_error(&de.pub); de.pub.error_exit = on_err; de.pub.output_message = on_msg;
  c.err = jpeg_std_error(&ce.pub); ce.pub.error_exit = on_err; ce.pub.output_message = on_msg;
  if (setjmp(de.jb) || setjmp(ce.jb)) {
    if (cc) jpeg_destroy_compress(&c);
    if (dc) jpeg_destroy_decompress(&d);
    if (*out) { free(*out); *out = NULL; }
    return 0;
  }
  jpeg_create_decompress(&d); dc = 1;
  jpeg_save_markers(&d, JPEG_APP0, 0xFFFF);
  jpeg_save_markers(&d, JPEG_APP0 + 2, 0xFFFF);
  jpeg_save_markers(&d, JPEG_APP0 + 14, 0xFFFF);
  jpeg_mem_src(&d, in, n);
  jpeg_read_header(&d, TRUE);
  jvirt_barray_ptr *coef = jpeg_read_coefficients(&d);
  jpeg_create_compress(&c); cc = 1;
  jpeg_mem_dest(&c, out, on);
  jpeg_copy_critical_parameters(&d, &c);
  c.optimize_coding = TRUE;
  c.write_JFIF_header = FALSE; c.write_Adobe_marker = FALSE;  /* the originals are copied below */
  jpeg_write_coefficients(&c, coef);
  for (jpeg_saved_marker_ptr m = d.marker_list; m; m = m->next)
    jpeg_write_marker(&c, m->marker, m->data, m->data_length);
  jpeg_finish_compress(&c);
  jpeg_finish_decompress(&d);
  jpeg_destroy_compress(&c); jpeg_destroy_decompress(&d);
  return 1;
}
int main(void) {
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY); _setmode(_fileno(stdout), _O_BINARY);
#endif
  unsigned char h[4];
  while (rd(h, 4)) {
    unsigned long n = h[0] | (h[1] << 8) | (h[2] << 16) | ((unsigned long)h[3] << 24);
    unsigned char *in = malloc(n ? n : 1);
    if (!in || (n && !rd(in, n))) return 1;
    unsigned char *out; unsigned long on;
    if (optimise(in, n, &out, &on) && on > 0 && on < n) wr_frame(out, on); else wr_frame(in, n);
    if (out) free(out);
    free(in);
  }
  return 0;
}
