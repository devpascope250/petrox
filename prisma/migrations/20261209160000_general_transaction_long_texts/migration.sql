-- A sale's reason and comments are free text: the old system kept them as
-- TEXT / LONGTEXT (one reason is 242 characters), so they are no longer cut at 191.
ALTER TABLE `GeneralTransaction` MODIFY `reason` LONGTEXT NULL, MODIFY `comments` LONGTEXT NULL;
